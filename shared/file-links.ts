/**
 * Cross-platform file link & mention parser and linear interactive Markdown
 * block splitter for VS Code Chat Bridge.
 *
 * Pure shared module (runs in both Paseo client & server runtimes):
 * - Zero Node.js imports, zero DOM APIs, zero catastrophic regexes (Hermes-safe).
 * - Modeled on Paseo 0.18.1's native inline file link contract (`file://` URLs,
 *   Windows drive & UNC paths, POSIX absolute paths, workspace-relative paths,
 *   `#L10-L25` / `:10-25` / `(10)` line references, percent-encoded spaces &
 *   Unicode), while keeping `javascript:`/`vbscript:`/`data:`/`blob:` blocked
 *   and preserving external `http(s)://` links.
 */

import { sanitizeMarkdownForPreview } from "./markdown";

export type FileLinkSourceType = "link" | "inline-code" | "bare" | "tool";

export interface ParsedFileLinkRef {
  /** Raw destination or token before decoding/normalization. */
  raw: string;
  /** Human-facing display text (e.g. link label or short path). */
  displayLabel: string;
  /** Decoded target path (without `#L...` / `:line` suffix). */
  path: string;
  /** Optional 1-based starting line number. */
  lineStart: number | null;
  /** Optional 1-based ending line number (>= lineStart). */
  lineEnd: number | null;
  /** True for Windows drive, UNC, or POSIX `/` absolute paths. */
  isAbsolute: boolean;
  /** True when originally written as a `file://` URL. */
  isFileUrl: boolean;
  /** True when starting with `~/` or `~\`. */
  isHomeRelative: boolean;
  /** Where this reference came from. */
  sourceType: FileLinkSourceType;
}

export type InlineRichSegment =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string; italic?: boolean; strike?: boolean }
  | { kind: "italic"; text: string; bold?: boolean; strike?: boolean }
  | { kind: "strike"; text: string; bold?: boolean; italic?: boolean }
  | { kind: "code"; text: string; bold?: boolean; italic?: boolean; strike?: boolean }
  | { kind: "external-link"; label: string; url: string; bold?: boolean; italic?: boolean; strike?: boolean }
  | { kind: "file-link"; label: string; ref: ParsedFileLinkRef; bold?: boolean; italic?: boolean; strike?: boolean };

export interface RichMarkdownLine {
  kind: "heading" | "quote" | "list-item" | "paragraph" | "hr" | "blank";
  level?: number;
  marker?: string;
  segments: InlineRichSegment[];
}

export type InteractiveMarkdownBlock =
  | { kind: "markdown"; markdown: string }
  | { kind: "code"; language: string; code: string; raw: string }
  | { kind: "rich"; lines: RichMarkdownLine[] };

export interface InteractiveMarkdownResult {
  blocks: InteractiveMarkdownBlock[];
  fileRefs: ParsedFileLinkRef[];
  hasCodeBlocks: boolean;
  hasInteractiveInlineLinks: boolean;
  /** Rich lines in paragraphs without a file link; used to budget native selectable text surfaces. */
  plainRichLineCount: number;
}

export type PromptTextSegment =
  | { kind: "text"; text: string }
  | { kind: "file-link"; text: string; ref: ParsedFileLinkRef; isCode?: boolean };

export interface PromptFileLinkResult {
  segments: PromptTextSegment[];
  fileRefs: ParsedFileLinkRef[];
  hasFileLink: boolean;
}

const MAX_PARSE_CHARS = 1_048_576; // 1 MiB
const MAX_FILE_REFS_PER_MESSAGE = 32;
const MAX_LINE_NUMBER = 10_000_000;

const UNSAFE_URL_SCHEMES = new Set(["javascript", "vbscript", "data", "blob"]);
const EXTERNAL_URL_SCHEMES = new Set(["http", "https", "mailto", "tel"]);

/** Known filenames without an extension that commonly appear in developer chats. */
const KNOWN_EXTENSIONLESS_FILENAMES = new Set([
  "dockerfile",
  "makefile",
  "gnumakefile",
  "cmakelists.txt",
  "gemfile",
  "rakefile",
  "procfile",
  "vagrantfile",
  "license",
  "readme",
  "changelog",
  "authors",
  "notice",
  "codeowners",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  ".npmrc",
  ".nvmrc",
  ".env",
  ".env.example",
  ".env.sample",
  ".env.template",
]);

/** Common text, code, config, doc, and image extensions for mention disambiguation. */
const KNOWN_FILE_EXTENSIONS = new Set([
  "md", "markdown", "mdx", "txt", "log", "rst", "adoc", "org", "tex",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "jsonl",
  "py", "pyi", "pyw", "rb", "php", "go", "rs", "java", "kt", "kts", "scala", "swift",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs", "vb", "zig", "nim", "lua",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "properties", "env", "lock",
  "xml", "html", "htm", "css", "scss", "sass", "less", "svg",
  "sql", "graphql", "gql", "proto", "prisma", "tf", "tfvars", "hcl",
  "csv", "tsv", "diff", "patch", "vue", "svelte", "astro",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "heif", "ico",
  "pdf", "zip", "tar", "gz", "tgz", "7z", "wasm", "db", "sqlite", "sqlite3",
]);

const FILE_ORIENTED_TOOL_NAMES = new Set([
  "read_file",
  "view",
  "view_file",
  "edit_file",
  "edit",
  "write_file",
  "create",
  "create_file",
  "replace_string_in_file",
  "multi_replace_string_in_file",
  "insert_edit_into_file",
  "delete_file",
  "open_file",
  "file_read",
  "file_write",
  "file_edit",
  "read",
  "write",
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiIdentChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 0x5f /* _ */ || code === 0x24 /* $ */;
}

function isHexDigit(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function safeDecodeURIComponent(value: string): string {
  if (!value.includes("%")) return value;
  // Decode valid %XX UTF-8 runs while preserving malformed literal `%` sequences.
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (
      value.charCodeAt(i) === 0x25 /* % */ &&
      i + 2 < value.length &&
      isHexDigit(value.charCodeAt(i + 1)) &&
      isHexDigit(value.charCodeAt(i + 2))
    ) {
      // Collect contiguous %XX sequences so multi-byte UTF-8 sequences decode intact.
      let end = i;
      while (
        end + 2 < value.length &&
        value.charCodeAt(end) === 0x25 &&
        isHexDigit(value.charCodeAt(end + 1)) &&
        isHexDigit(value.charCodeAt(end + 2))
      ) {
        end += 3;
      }
      const chunk = value.slice(i, end);
      try {
        out += decodeURIComponent(chunk);
      } catch {
        out += chunk;
      }
      i = end;
      continue;
    }
    out += value[i];
    i += 1;
  }
  return out;
}

export function isWindowsDrivePath(p: string): boolean {
  return (
    p.length >= 3 &&
    isAsciiLetter(p.charCodeAt(0)) &&
    p.charCodeAt(1) === 0x3a /* : */ &&
    (p.charCodeAt(2) === 0x2f /* / */ || p.charCodeAt(2) === 0x5c /* \ */)
  );
}

function stripTrailingForwardSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f /* / */) {
    end -= 1;
  }
  return end === s.length ? s : s.slice(0, end);
}

function isSlashChar(code: number): boolean {
  return code === 0x2f /* / */ || code === 0x5c /* \ */;
}

export function isUncPath(p: string): boolean {
  // Catch ALL 2-slash network / device prefixes regardless of slash mixing: `\\`, `//`, `/\`, `\/`
  return (
    p.length > 2 &&
    isSlashChar(p.charCodeAt(0)) &&
    isSlashChar(p.charCodeAt(1)) &&
    !isSlashChar(p.charCodeAt(2))
  );
}

export function isAbsoluteFilePath(p: string): boolean {
  if (!p) return false;
  return isWindowsDrivePath(p) || isUncPath(p) || p.startsWith("/");
}

export function isHomeRelativePath(p: string): boolean {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\");
}

export function normalizeComparablePath(p: string | null | undefined): string {
  if (!p) return "";
  let s = p.trim();
  if (!s) return "";
  if (s.toLowerCase().startsWith("file://")) {
    const parsed = parseFileUrlToTarget(s);
    if (parsed) s = parsed.path;
  }
  const winDrive = isWindowsDrivePath(s) || /^\/[A-Za-z]:[\\/]/.test(s);
  if (/^\/[A-Za-z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  const unc = isUncPath(s);
  s = s.replaceAll("\\", "/");
  let end = s.length;
  while (end > 1 && s.charCodeAt(end - 1) === 0x2f /* / */ && !(winDrive && end === 3)) {
    end -= 1;
  }
  if (end < s.length) {
    s = s.slice(0, end);
  }
  if (unc && !s.startsWith("//")) {
    let lead = 0;
    while (lead < s.length && s.charCodeAt(lead) === 0x2f) lead += 1;
    s = "//" + s.slice(lead);
  }
  return winDrive || unc ? s.toLowerCase() : s;
}

export function resolveFileLinkPathFromBase(
  baseFilePath: string | null | undefined,
  relativePath: string,
): string | null {
  const base = normalizeComparablePath(baseFilePath);
  const raw = relativePath.trim();
  if (!base || !raw || isAbsoluteFilePath(raw) || isHomeRelativePath(raw)) return null;
  const slashBase = base.replaceAll("\\", "/");
  const baseSlash = slashBase.lastIndexOf("/");
  if (baseSlash < 0) return null;
  const directory = slashBase.slice(0, baseSlash);
  const prefix =
    isWindowsDrivePath(slashBase) && directory.length >= 2
      ? directory.slice(0, 2)
      : slashBase.startsWith("/")
        ? "/"
        : "";
  const tail =
    prefix && directory.toLowerCase().startsWith(prefix.toLowerCase())
      ? directory.slice(prefix.length).replace(/^\/+/, "")
      : directory.replace(/^\/+/, "");
  const parts = tail ? tail.split("/").filter(Boolean) : [];
  for (const seg of raw.replaceAll("\\", "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  const joined = parts.join("/");
  if (prefix === "/") return `/${joined}`;
  return joined ? `${prefix}${prefix ? "/" : ""}${joined}` : prefix;
}

export function fileBasenameCrossPlatform(filePath: string): string {
  const clean = stripTrailingForwardSlashes(filePath.replaceAll("\\", "/"));
  if (!clean) return filePath;
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function fileExtensionLower(filePath: string): string {
  const base = fileBasenameCrossPlatform(filePath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function formatLineRangeBadge(
  lineStart: number | null | undefined,
  lineEnd?: number | null | undefined,
): string {
  if (typeof lineStart !== "number" || !Number.isFinite(lineStart) || lineStart <= 0) {
    return "";
  }
  const start = Math.floor(lineStart);
  const end =
    typeof lineEnd === "number" && Number.isFinite(lineEnd) && lineEnd >= start
      ? Math.floor(lineEnd)
      : null;
  if (end && end !== start) {
    return `L${start}-L${end}`;
  }
  return `L${start}`;
}

function parsePositiveInt(s: string): number | null {
  if (!s || s.length > 9) return null;
  for (let i = 0; i < s.length; i += 1) {
    if (!isAsciiDigit(s.charCodeAt(i))) return null;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_LINE_NUMBER) return null;
  return n;
}

/**
 * Parse GitHub/VS Code/Paseo line hash fragments:
 * `#L10`, `#L10-L25`, `#L10-25`, `#L10C4-L25C10`, `#10`, `#10-25`.
 */
export function parseLineFragment(
  rawHash: string,
): { lineStart: number | null; lineEnd: number | null; recognized: boolean } {
  const trimmed = rawHash.startsWith("#") ? rawHash.slice(1).trim() : rawHash.trim();
  if (!trimmed) {
    return { lineStart: null, lineEnd: null, recognized: false };
  }
  let s = trimmed;
  if (s[0] === "L" || s[0] === "l") {
    s = s.slice(1);
  }
  const dashIdx = s.indexOf("-");
  const leftPart = dashIdx >= 0 ? s.slice(0, dashIdx) : s;
  const rightPart = dashIdx >= 0 ? s.slice(dashIdx + 1) : "";

  const stripCol = (part: string): string => {
    let p = part;
    if (p[0] === "L" || p[0] === "l") p = p.slice(1);
    const cIdx = p.search(/[Cc:]/);
    return cIdx >= 0 ? p.slice(0, cIdx) : p;
  };

  const start = parsePositiveInt(stripCol(leftPart));
  if (start === null) {
    return { lineStart: null, lineEnd: null, recognized: false };
  }
  if (!rightPart) {
    return { lineStart: start, lineEnd: null, recognized: true };
  }
  const end = parsePositiveInt(stripCol(rightPart));
  if (end === null || end < start) {
    return { lineStart: null, lineEnd: null, recognized: false };
  }
  return { lineStart: start, lineEnd: end, recognized: true };
}

/**
 * Strip trailing `:line`, `:line:col`, `:line-end`, `(line)`, `(line,col)`, `(line-end)`,
 * or `#Lline-Lend` suffix from a path string in linear time without ambiguous regexes.
 */
export function splitPathAndLines(rawPath: string): {
  path: string;
  lineStart: number | null;
  lineEnd: number | null;
} {
  let base = rawPath.trim();
  let lineStart: number | null = null;
  let lineEnd: number | null = null;

  // 1. `#L10-L25` fragment
  const hashIdx = base.indexOf("#");
  if (hashIdx > 0) {
    const frag = parseLineFragment(base.slice(hashIdx));
    if (frag.recognized) {
      base = base.slice(0, hashIdx);
      lineStart = frag.lineStart;
      lineEnd = frag.lineEnd;
      return { path: base, lineStart, lineEnd };
    }
  }

  // 2. `(10)` / `(10,4)` / `(10-25)` suffix
  if (base.endsWith(")")) {
    const openIdx = base.lastIndexOf("(");
    if (openIdx > 0) {
      const inner = base.slice(openIdx + 1, -1).trim();
      const dash = inner.indexOf("-");
      const left = (dash >= 0 ? inner.slice(0, dash) : inner).split(",")[0] ?? "";
      const right = dash >= 0 ? (inner.slice(dash + 1).split(",")[0] ?? "") : "";
      const sNum = parsePositiveInt(left.trim());
      const eNum = right ? parsePositiveInt(right.trim()) : null;
      if (sNum !== null && (!right || (eNum !== null && eNum >= sNum))) {
        return {
          path: base.slice(0, openIdx).trim(),
          lineStart: sNum,
          lineEnd: eNum,
        };
      }
    }
  }

  // 3. `:10`, `:10:4`, `:10-25`, `:10:4-25:8` (never splitting Windows drive `C:`)
  const minColonIdx = isWindowsDrivePath(base) ? 2 : 0;
  let colonIdx = base.lastIndexOf(":");
  // Check for `:line:col` where there is an earlier `:line`
  if (colonIdx > minColonIdx) {
    const tail = base.slice(colonIdx + 1);
    const prevColon = base.lastIndexOf(":", colonIdx - 1);
    // Try two-colon form first: `path:10:4` or `path:10:4-25:8`
    if (prevColon > minColonIdx) {
      const mid = base.slice(prevColon + 1, colonIdx);
      const midNum = parsePositiveInt(mid);
      if (midNum !== null) {
        const dashInTail = tail.indexOf("-");
        if (dashInTail === -1) {
          if (parsePositiveInt(tail) !== null) {
            return {
              path: base.slice(0, prevColon),
              lineStart: midNum,
              lineEnd: null,
            };
          }
        } else {
          const colA = parsePositiveInt(tail.slice(0, dashInTail));
          const endPart = tail.slice(dashInTail + 1);
          const endLine = parsePositiveInt(endPart.split(":")[0] ?? "");
          if (colA !== null && endLine !== null && endLine >= midNum) {
            return {
              path: base.slice(0, prevColon),
              lineStart: midNum,
              lineEnd: endLine,
            };
          }
        }
      }
    }

    // Single-colon form: `path:10` or `path:10-25`
    const dash = tail.indexOf("-");
    if (dash === -1) {
      const sNum = parsePositiveInt(tail);
      if (sNum !== null) {
        return {
          path: base.slice(0, colonIdx),
          lineStart: sNum,
          lineEnd: null,
        };
      }
    } else {
      const sNum = parsePositiveInt(tail.slice(0, dash));
      const eNum = parsePositiveInt(tail.slice(dash + 1));
      if (sNum !== null && eNum !== null && eNum >= sNum) {
        return {
          path: base.slice(0, colonIdx),
          lineStart: sNum,
          lineEnd: eNum,
        };
      }
    }
  }

  return { path: base, lineStart: null, lineEnd: null };
}

/**
 * Decode a `file://` URL (Windows drive, encoded `c%3A`, UNC, localhost, or POSIX)
 * into a local filesystem path and optional `#L...` line range.
 */
export function parseFileUrlToTarget(rawUrl: string): {
  path: string;
  lineStart: number | null;
  lineEnd: number | null;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return null;
  if (trimmed.includes("\0")) return null;

  let hash = "";
  let withoutHash = trimmed;
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    hash = trimmed.slice(hashIdx);
    withoutHash = trimmed.slice(0, hashIdx);
  }
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx >= 0) {
    withoutHash = withoutHash.slice(0, queryIdx);
  }

  const afterScheme = withoutHash.slice("file://".length);
  if (!afterScheme) return null;

  let decodedPath = "";
  if (afterScheme.startsWith("/")) {
    // Local file: `file:///C:/...`, `file:///c%3A/...`, or `file:///Users/...`
    const decoded = safeDecodeURIComponent(afterScheme);
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
      decodedPath = decoded.slice(1).replaceAll("/", "\\");
    } else {
      decodedPath = decoded;
    }
  } else {
    // Authority present: `file://localhost/...` or UNC `file://server/share/...`
    const slashIdx = afterScheme.indexOf("/");
    if (slashIdx <= 0) return null;
    const host = afterScheme.slice(0, slashIdx);
    const rest = safeDecodeURIComponent(afterScheme.slice(slashIdx));
    if (host.toLowerCase() === "localhost") {
      if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(rest)) {
        decodedPath = rest.slice(1).replaceAll("/", "\\");
      } else {
        decodedPath = rest;
      }
    } else {
      decodedPath = `\\\\${host}${rest.replaceAll("/", "\\")}`;
    }
  }

  if (!decodedPath || decodedPath.includes("\0")) return null;

  const frag = parseLineFragment(hash);
  if (frag.recognized) {
    return { path: decodedPath, lineStart: frag.lineStart, lineEnd: frag.lineEnd };
  }

  // Some tools embed `:line` inside the file URL pathname (e.g. `file:///C:/a/b.ts:42`)
  const split = splitPathAndLines(decodedPath);
  return {
    path: split.path,
    lineStart: split.lineStart,
    lineEnd: split.lineEnd,
  };
}

/**
 * Inspect whether a raw destination string has an explicit URL scheme (e.g. `https`,
 * `javascript`, `file`), ignoring Windows drive letters (`C:\` or `C:/`) and
 * handling HTML-entity/backslash obfuscation conservatively.
 */
export function detectScheme(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isWindowsDrivePath(trimmed)) return null;
  let scheme = "";
  for (let i = 0; i < trimmed.length && i < 40; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    if (code === 0x3a /* : */) {
      return scheme.length > 0 ? scheme : null;
    }
    if (code === 0x2f /* / */ || code === 0x5c /* \ */ || code === 0x3f /* ? */ || code === 0x23 /* # */) {
      return null;
    }
    if (scheme.length === 0) {
      if (!isAsciiLetter(code)) return null;
    } else if (
      !isAsciiLetter(code) &&
      !isAsciiDigit(code) &&
      code !== 0x2b /* + */ &&
      code !== 0x2d /* - */ &&
      code !== 0x2e /* . */
    ) {
      return null;
    }
    scheme += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 32 : code);
  }
  return null;
}

function looksLikePlausibleFilePath(candidatePath: string, explicitLink: boolean): boolean {
  if (!candidatePath || candidatePath.length > 1024 || candidatePath.includes("\0")) {
    return false;
  }
  if (candidatePath.startsWith("#") || candidatePath.startsWith("?")) {
    return false;
  }
  if (candidatePath.includes("://")) {
    return false;
  }
  // Reject code expressions / method calls / CLI flags
  if (
    candidatePath.startsWith("-") ||
    candidatePath.includes("()") ||
    candidatePath.includes("=>") ||
    candidatePath.includes(";") ||
    candidatePath.includes("\n") ||
    candidatePath.includes("\r")
  ) {
    return false;
  }

  const normalized = candidatePath.replaceAll("\\", "/");
  const isWinDrive = isWindowsDrivePath(candidatePath);
  const isUnc = isUncPath(candidatePath);
  const isAbs = isAbsoluteFilePath(candidatePath);
  const isHome = isHomeRelativePath(candidatePath);
  if (isAbs || isHome) {
    // Reject bare filesystem/drive/home roots (`/`, `C:/`, `C:`, `/C:`, `~`, `~/`, `//`) even in explicit links
    if (
      normalized === "/" ||
      normalized === "~" ||
      normalized === "~/" ||
      /^[A-Za-z]:\/?$/.test(normalized) ||
      /^\/[A-Za-z]:\/?$/.test(normalized)
    ) {
      return false;
    }
    if (candidatePath.includes("?")) return false;
    const hasTrailingSlash = normalized.endsWith("/");
    const cleanNoTrail = stripTrailingForwardSlashes(normalized);
    if (!cleanNoTrail || cleanNoTrail === "~" || /^[A-Za-z]:$/.test(cleanNoTrail)) {
      return false;
    }

    let segs: string[];
    if (isWinDrive) {
      segs = cleanNoTrail.slice(2).split("/").filter(Boolean);
    } else if (isHome) {
      segs = cleanNoTrail.slice(1).split("/").filter(Boolean);
    } else if (isUnc) {
      let lead = 0;
      while (lead < cleanNoTrail.length && cleanNoTrail.charCodeAt(lead) === 0x2f) lead += 1;
      segs = cleanNoTrail.slice(lead).split("/").filter(Boolean);
    } else {
      segs = cleanNoTrail.split("/").filter(Boolean);
    }
    if (segs.length === 0 || segs.every((seg) => seg === "." || seg === "..")) {
      return false;
    }

    const base = fileBasenameCrossPlatform(cleanNoTrail);
    const baseLower = base.toLowerCase();
    const ext = fileExtensionLower(cleanNoTrail);
    const hasKnownFileBasename =
      (ext.length > 0 && KNOWN_FILE_EXTENSIONS.has(ext)) || KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower);

    if (explicitLink) {
      // Allow explicit UNC links to flow to server `UNC_BLOCKED` error; require at least host + share
      if (isUnc) return segs.length >= 2;
      // Reject single-segment POSIX `/plan`, `/goal`, `/about` without an explicit file extension or known filename
      if (!isWinDrive && !isHome && segs.length === 1) {
        return hasKnownFileBasename;
      }
      return true;
    }

    // For inline-code or bare mentions: reject directory mentions (`~/Documents`, `~/.copilot`,
    // `C:\Work\Cloud Sync - Corp`), trailing slashes, shell operators, and slash commands
    // (`/plan`, `/goal`, `/switch-workspace`, `/name args`).
    if (hasTrailingSlash) return false;
    if (
      candidatePath.includes("&&") ||
      candidatePath.includes("||") ||
      candidatePath.includes("|") ||
      candidatePath.includes("`") ||
      candidatePath.includes("<") ||
      candidatePath.includes(">")
    ) {
      return false;
    }
    if (!isWinDrive && !isHome && !isUnc) {
      // POSIX `/...` in inline code: reject spaces (`/open README.md`) and single-segment root tokens (`/plan`)
      if (/\s/.test(candidatePath)) return false;
      if (segs.length < 2) return false;
    }
    return hasKnownFileBasename;
  }

  // Relative paths
  if (!explicitLink && /\s/.test(candidatePath)) {
    return false;
  }

  const cleanNoTrail = stripTrailingForwardSlashes(normalized);
  if (!cleanNoTrail || cleanNoTrail === "." || cleanNoTrail === "..") {
    return false;
  }
  // Reject pure parent-traversal links (`../..`, `../../..`) that name no actual file/folder
  const relSegments = cleanNoTrail.split("/").filter(Boolean);
  if (relSegments.length > 0 && relSegments.every((seg) => seg === "." || seg === "..")) {
    return false;
  }

  const base = fileBasenameCrossPlatform(cleanNoTrail);
  const baseLower = base.toLowerCase();
  const ext = fileExtensionLower(cleanNoTrail);
  const hasSlash = cleanNoTrail.includes("/");

  if (explicitLink) {
    // Explicit Markdown link `[label](dest)` allows relative paths & dirs (e.g. `docs/ARCHITECTURE.md`, `client/`)
    if (candidatePath.includes("?")) return false;
    if (hasSlash || ext.length > 0 || KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower)) {
      return true;
    }
    return false;
  }

  // For inline-code or bare mentions, require strong file-like signal to avoid false positives
  if (candidatePath.includes("?")) return false;

  // Reject version numbers (`0.18.1`, `v1.2.3`) and IP addresses (`127.0.0.1`)
  if (/^v?\d+(?:\.\d+)+$/i.test(cleanNoTrail)) return false;

  // Reject package scopes without file extension unless they have a real file extension
  if (cleanNoTrail.startsWith("@") && !ext) return false;

  if (KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower)) {
    return true;
  }

  if (ext && KNOWN_FILE_EXTENSIONS.has(ext)) {
    // Avoid matching JS member access like `obj.ts` or `foo.md` only when single-letter stem without slash
    const stem = base.slice(0, -(ext.length + 1));
    if (!hasSlash && stem.length === 0) return false;
    // Reject obvious object property expressions with multiple dots and no slash unless known compound ext
    if (!hasSlash && stem.includes(".")) {
      const allowedCompound =
        baseLower.endsWith(".d.ts") ||
        baseLower.endsWith(".test.ts") ||
        baseLower.endsWith(".test.tsx") ||
        baseLower.endsWith(".test.mjs") ||
        baseLower.endsWith(".test.js") ||
        baseLower.endsWith(".spec.ts") ||
        baseLower.endsWith(".spec.tsx") ||
        baseLower.endsWith(".zh-cn.md") ||
        baseLower.endsWith(".env.example") ||
        baseLower.endsWith(".env.sample") ||
        baseLower.endsWith(".tar.gz");
      if (!allowedCompound && !baseLower.startsWith(".")) {
        return false;
      }
    }
    return true;
  }

  // Relative nested path with explicit `./` or `../` prefix and path separator
  if ((cleanNoTrail.startsWith("./") || cleanNoTrail.startsWith("../")) && base.length > 0) {
    return true;
  }

  return false;
}

function hasObfuscatedUnsafeScheme(rawToken: string): boolean {
  let decoded = rawToken;
  if (decoded.includes("&")) {
    decoded = decoded.replace(/&#x([0-9a-f]{1,6});?|&#([0-9]{1,7});?|&([a-z]{2,10});/gi, (m, hex, dec, named) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      const n = String(named || "").toLowerCase();
      if (n === "colon") return ":";
      if (n === "tab") return "\t";
      if (n === "newline") return "\n";
      if (n === "sol") return "/";
      if (n === "bsol") return "\\";
      return m;
    });
  }
  // Strip ASCII control chars, whitespace, and backslash escapes before checking leading scheme
  let compact = "";
  for (let i = 0; i < decoded.length && compact.length < 24; i += 1) {
    const ch = decoded.charCodeAt(i);
    if (ch <= 0x20 || ch === 0x7f || ch === 0x5c /* \ */) continue;
    compact += decoded[i].toLowerCase();
  }
  return (
    compact.startsWith("javascript:") ||
    compact.startsWith("vbscript:") ||
    compact.startsWith("data:") ||
    compact.startsWith("blob:") ||
    compact.startsWith("about:")
  );
}

/**
 * Parse a raw Markdown link destination, inline code token, or bare path into a
 * `ParsedFileLinkRef`, or return `null` if it is external, unsafe, or not a file.
 */
export function parseFileLinkTarget(
  raw: string,
  options?: {
    explicitLink?: boolean;
    label?: string;
    sourceType?: FileLinkSourceType;
  },
): ParsedFileLinkRef | null {
  const explicitLink = options?.explicitLink ?? false;
  const sourceType = options?.sourceType ?? (explicitLink ? "link" : "inline-code");
  let token = (raw ?? "").trim();
  if (!token || token.length > 2048 || token.includes("\0")) return null;

  // Unwrap angle brackets `<...>` used in CommonMark destinations with spaces
  if (explicitLink && token.startsWith("<") && token.endsWith(">") && token.length > 2) {
    token = token.slice(1, -1).trim();
  }
  // Unwrap surrounding quotes on non-link tokens
  if (!explicitLink && token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      token = token.slice(1, -1).trim();
    }
  }
  if (!token) return null;

  // Decode HTML entities and reject obfuscated / backslash-escaped unsafe schemes
  if (hasObfuscatedUnsafeScheme(token)) {
    return null;
  }

  const scheme = detectScheme(token);
  if (scheme) {
    if (UNSAFE_URL_SCHEMES.has(scheme) || EXTERNAL_URL_SCHEMES.has(scheme)) {
      return null;
    }
    if (scheme === "file") {
      const parsedFileUrl = parseFileUrlToTarget(token);
      if (!parsedFileUrl || !parsedFileUrl.path) return null;
      if (!looksLikePlausibleFilePath(parsedFileUrl.path, true)) return null;
      const baseName = fileBasenameCrossPlatform(parsedFileUrl.path);
      return {
        raw: token,
        displayLabel: options?.label?.trim() || baseName || parsedFileUrl.path,
        path: parsedFileUrl.path,
        lineStart: parsedFileUrl.lineStart,
        lineEnd: parsedFileUrl.lineEnd,
        isAbsolute: isAbsoluteFilePath(parsedFileUrl.path),
        isFileUrl: true,
        isHomeRelative: false,
        sourceType,
      };
    }
    // Other custom URI schemes (`vscode://`, `ahp-session:/`, `mailto:`, etc.) are not local files
    return null;
  }

  // Handle `/C:/...` leading slash before Windows drive letter in Markdown links
  let candidate = token;
  if (/^\/[A-Za-z]:[\\/]/.test(candidate)) {
    candidate = candidate.slice(1);
  }
  if (explicitLink && candidate.includes("%")) {
    // Decode percent-encoded paths in Markdown link hrefs (`My%20Doc.md#L10`), keeping `#` intact
    const hashIdx = candidate.indexOf("#");
    if (hashIdx >= 0) {
      candidate = safeDecodeURIComponent(candidate.slice(0, hashIdx)) + candidate.slice(hashIdx);
    } else {
      candidate = safeDecodeURIComponent(candidate);
    }
  }

  const split = splitPathAndLines(candidate);
  if (!split.path) return null;
  if (!looksLikePlausibleFilePath(split.path, explicitLink)) {
    return null;
  }

  const cleanPath = split.path;
  const baseName = fileBasenameCrossPlatform(cleanPath);
  return {
    raw: token,
    displayLabel: options?.label?.trim() || baseName || cleanPath,
    path: cleanPath,
    lineStart: split.lineStart,
    lineEnd: split.lineEnd,
    isAbsolute: isAbsoluteFilePath(cleanPath),
    isFileUrl: false,
    isHomeRelative: isHomeRelativePath(cleanPath),
    sourceType,
  };
}

/**
 * Deduplication key for file link chips (path + line range).
 */
export function fileLinkDedupKey(ref: Pick<ParsedFileLinkRef, "path" | "lineStart" | "lineEnd">): string {
  return `${normalizeComparablePath(ref.path)}#${ref.lineStart ?? ""}-${ref.lineEnd ?? ""}`;
}

/**
 * Infer a previewable file target from a normalized ToolCall (`filePath` or
 * file-oriented tool name + `arg`).
 */
export function inferToolCallFileTarget(tc: {
  name: string;
  arg?: string | null;
  filePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
}): ParsedFileLinkRef | null {
  if (typeof tc.filePath === "string" && tc.filePath.trim()) {
    const parsed = parseFileLinkTarget(tc.filePath.trim(), {
      explicitLink: true,
      sourceType: "tool",
    });
    if (parsed) {
      return {
        ...parsed,
        lineStart: tc.lineStart ?? parsed.lineStart,
        lineEnd: tc.lineEnd ?? parsed.lineEnd,
      };
    }
  }
  const toolLower = (tc.name || "").trim().toLowerCase();
  if (FILE_ORIENTED_TOOL_NAMES.has(toolLower) && typeof tc.arg === "string" && tc.arg.trim()) {
    const rawArg = tc.arg.trim();
    // Skip truncated summaries ending in ellipsis (`…`) when no full filePath was extracted
    if (rawArg.endsWith("…")) return null;
    const parsed = parseFileLinkTarget(rawArg, {
      explicitLink: true,
      sourceType: "tool",
    });
    if (parsed) {
      return {
        ...parsed,
        lineStart: tc.lineStart ?? parsed.lineStart,
        lineEnd: tc.lineEnd ?? parsed.lineEnd,
      };
    }
  }
  return null;
}

// ─── Linear O(n) Markdown block & inline parser for interactive file links ──

function parseFenceOpen(line: string): { ch: "`" | "~"; len: number; language: string } | null {
  let p = 0;
  while (p < line.length && p < 3 && (line.charCodeAt(p) === 0x20 || line.charCodeAt(p) === 0x09)) {
    p += 1;
  }
  if (p >= line.length) return null;
  const ch = line[p];
  if (ch !== "`" && ch !== "~") return null;
  let len = 1;
  while (p + len < line.length && line[p + len] === ch) len += 1;
  if (len < 3 || len > 20) return null;
  const info = line.slice(p + len).trim();
  if (ch === "`" && info.includes("`")) return null;
  const lang = info.split(/\s+/)[0] || "";
  return { ch, len, language: lang };
}

function isFenceClose(line: string, ch: "`" | "~", minLen: number): boolean {
  let p = 0;
  while (p < line.length && p < 3 && (line.charCodeAt(p) === 0x20 || line.charCodeAt(p) === 0x09)) {
    p += 1;
  }
  let len = 0;
  while (p + len < line.length && line[p + len] === ch) len += 1;
  if (len < minLen) return false;
  for (let k = p + len; k < line.length; k += 1) {
    const code = line.charCodeAt(k);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0d) return false;
  }
  return true;
}

function isSafeHttpUrl(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  return s.startsWith("http://") || s.startsWith("https://");
}

interface InlineDestCache {
  lastCloseParen: number;
  lastCloseAngle: number;
  lastDoubleQuote: number;
  lastSingleQuote: number;
  noSpaceCloseFrom: number;
}

function createInlineDestCache(text: string): InlineDestCache {
  return {
    lastCloseParen: text.lastIndexOf(")"),
    lastCloseAngle: text.lastIndexOf(">"),
    lastDoubleQuote: text.lastIndexOf('"'),
    lastSingleQuote: text.lastIndexOf("'"),
    noSpaceCloseFrom: text.length,
  };
}

function stripOptionalTrailingTitle(rawInner: string): string {
  const trimmed = rawInner.trim();
  if (trimmed.length < 4) return trimmed;
  const lastCh = trimmed[trimmed.length - 1];
  if (lastCh !== '"' && lastCh !== "'") return trimmed;
  // Find matching opening quote preceded by whitespace
  let q = trimmed.length - 2;
  while (q > 0) {
    if (trimmed[q] === lastCh) {
      let bs = 0;
      for (let k = q - 1; k >= 0 && trimmed[k] === "\\"; k -= 1) bs += 1;
      if (bs % 2 === 0) {
        if (trimmed[q - 1] === " " || trimmed[q - 1] === "\t") {
          return trimmed.slice(0, q).trim();
        }
        break;
      }
    }
    q -= 1;
  }
  return trimmed;
}

function looksLikeSpaceContainingLocalDest(candidate: string, forImage: boolean): boolean {
  if (!candidate || candidate.includes("\n") || candidate.includes("\r") || candidate.includes("](")) {
    return false;
  }
  const lower = candidate.toLowerCase();
  if (lower.startsWith("file://")) return true;
  if (forImage) {
    if (
      lower.startsWith("http://") ||
      lower.startsWith("https://") ||
      lower.startsWith("data:") ||
      lower.startsWith("blob:")
    ) {
      return true;
    }
  }
  if (isWindowsDrivePath(candidate) || isHomeRelativePath(candidate)) {
    return parseFileLinkTarget(candidate, { explicitLink: true }) !== null;
  }
  if (candidate.startsWith("/") || candidate.startsWith("./") || candidate.startsWith("../")) {
    const parsed = parseFileLinkTarget(candidate, { explicitLink: true });
    if (!parsed) return false;
    const ext = fileExtensionLower(parsed.path);
    const baseLower = fileBasenameCrossPlatform(parsed.path).toLowerCase();
    return forImage || (ext.length > 0 && KNOWN_FILE_EXTENSIONS.has(ext)) || KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower);
  }
  // Relative paths with spaces (e.g. `docs/My Guide.md`): require explicit file extension or known filename
  const parsed = parseFileLinkTarget(candidate, { explicitLink: true });
  if (!parsed) return false;
  const ext = fileExtensionLower(parsed.path);
  const baseLower = fileBasenameCrossPlatform(parsed.path).toLowerCase();
  return (ext.length > 0 && KNOWN_FILE_EXTENSIONS.has(ext)) || KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower);
}

function parseLinkDestLinear(
  text: string,
  openParenIdx: number,
  cache?: InlineDestCache,
  options?: { forImage?: boolean },
): { url: string; endIdx: number } | null {
  if (cache && openParenIdx >= cache.lastCloseParen) return null;
  let p = openParenIdx + 1;
  while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
  if (p >= text.length) return null;

  const contentStart = p;
  let url = "";
  let angleBracketed = false;
  if (text[p] === "<") {
    angleBracketed = true;
    if (cache && p >= cache.lastCloseAngle) return null;
    // CommonMark §6.3: angle-bracketed destinations cannot contain line endings or unescaped `<` / `>`.
    // Stopping on unescaped `<` also prevents quadratic rescans on repeated `[a](<x ... >x)`.
    let q = p + 1;
    let closeAngle = -1;
    while (q < text.length) {
      const ch = text[q];
      if (ch === "\\" && q + 1 < text.length) {
        q += 2;
        continue;
      }
      if (ch === ">") {
        closeAngle = q;
        break;
      }
      if (ch === "<" || ch === "\n" || ch === "\r") {
        break;
      }
      q += 1;
    }
    if (closeAngle === -1) return null;
    url = text.slice(p + 1, closeAngle).trim();
    p = closeAngle + 1;
  } else {
    const start = p;
    let depth = 0;
    while (p < text.length) {
      const ch = text[p];
      if (ch === "\\" && p + 1 < text.length) {
        p += 2;
        continue;
      }
      if (ch === "(") {
        depth += 1;
        if (depth > 16) return null;
      } else if (ch === ")") {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        break;
      }
      p += 1;
    }
    url = text.slice(start, p).trim();
  }

  // Skip optional link title ("..." or '...') before closing `)`
  while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
  if (p < text.length && (text[p] === '"' || text[p] === "'")) {
    const quote = text[p];
    const lastQuote = cache ? (quote === '"' ? cache.lastDoubleQuote : cache.lastSingleQuote) : text.length;
    if (p < lastQuote) {
      p += 1;
      while (p < text.length && text[p] !== quote) {
        if (text[p] === "\\" && p + 1 < text.length) p += 2;
        else p += 1;
      }
      if (p < text.length) {
        p += 1;
        while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
      }
    }
  }

  if (p < text.length && text[p] === ")") {
    return { url, endIdx: p + 1 };
  }

  // Fallback for unencoded spaces in local file destinations such as
  // `[JOURNAL.md](file:///C:/Work/Cloud Sync - Corp/repo/JOURNAL.md#L10)`
  if (!angleBracketed && (!cache || openParenIdx < cache.noSpaceCloseFrom)) {
    let q = contentStart;
    let depth = 0;
    let closeParen = -1;
    while (q < text.length) {
      const ch = text[q];
      if (ch === "\\" && q + 1 < text.length) {
        q += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") break;
      if (ch === "]" && q + 1 < text.length && text[q + 1] === "(") {
        break;
      }
      if (ch === "(") {
        depth += 1;
        if (depth > 16) break;
      } else if (ch === ")") {
        if (depth === 0) {
          closeParen = q;
          break;
        }
        depth -= 1;
      }
      q += 1;
    }
    if (closeParen === -1) {
      if (cache && q >= text.length) {
        cache.noSpaceCloseFrom = Math.min(cache.noSpaceCloseFrom, openParenIdx);
      }
      return null;
    }
    const rawInner = text.slice(contentStart, closeParen);
    const candidate = stripOptionalTrailingTitle(rawInner);
    if (looksLikeSpaceContainingLocalDest(candidate, Boolean(options?.forImage))) {
      return { url: candidate, endIdx: closeParen + 1 };
    }
  }

  return null;
}

const MAX_REF_LABEL_RAW_CHARS = 1024;

function collectRefDefinitions(lines: string[]): Map<string, string> {
  const defs = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("[")) continue;
    const close = trimmed.indexOf("]:");
    if (close <= 1 || close - 1 > MAX_REF_LABEL_RAW_CHARS) continue;
    const label = trimmed.slice(1, close).trim().replace(/\s+/g, " ").toLowerCase();
    if (!label || defs.has(label)) continue;
    let rest = trimmed.slice(close + 2).trim();
    if (!rest && i + 1 < lines.length) {
      rest = lines[i + 1].trim();
    }
    if (!rest) continue;
    let url = "";
    if (rest.startsWith("<")) {
      const gt = rest.indexOf(">");
      if (gt > 1) url = rest.slice(1, gt).trim();
    } else if (
      rest.toLowerCase().startsWith("file://") ||
      isWindowsDrivePath(rest) ||
      isHomeRelativePath(rest)
    ) {
      url = stripOptionalTrailingTitle(rest);
    } else {
      url = rest.split(/\s+/)[0] || "";
    }
    if (url) defs.set(label, url);
  }
  return defs;
}

function findInlineCodeSpansLinear(text: string): Map<number, number> {
  const spans = new Map<number, number>();
  if (!text.includes("`")) return spans;

  const runs: Array<{ start: number; len: number; escaped: boolean }> = [];
  const positionsByLen = new Map<number, number[]>();

  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x60 /* ` */) {
      let bs = 0;
      let k = i - 1;
      while (k >= 0 && text.charCodeAt(k) === 0x5c /* \ */) {
        bs += 1;
        k -= 1;
      }
      let len = 1;
      while (i + len < text.length && text.charCodeAt(i + len) === 0x60) {
        len += 1;
      }
      const runIndex = runs.length;
      runs.push({ start: i, len, escaped: bs % 2 === 1 });
      let list = positionsByLen.get(len);
      if (!list) {
        list = [];
        positionsByLen.set(len, list);
      }
      list.push(runIndex);
      i += len;
    } else {
      i += 1;
    }
  }

  const cursorByLen = new Map<number, number>();
  let idx = 0;
  while (idx < runs.length) {
    const run = runs[idx];
    if (run.escaped) {
      idx += 1;
      continue;
    }
    const list = positionsByLen.get(run.len)!;
    let cur = cursorByLen.get(run.len) ?? 0;
    while (cur < list.length && list[cur] <= idx) cur += 1;
    cursorByLen.set(run.len, cur);
    if (cur < list.length) {
      const closeRunIdx = list[cur];
      const closeRun = runs[closeRunIdx];
      spans.set(run.start, closeRun.start + closeRun.len);
      cursorByLen.set(run.len, cur + 1);
      idx = closeRunIdx + 1;
    } else {
      idx += 1;
    }
  }
  return spans;
}

function computeBracketPairsLinear(
  text: string,
  codeSpanEndAt: ReadonlyMap<number, number>,
): Map<number, number> {
  const pairs = new Map<number, number>();
  if (!text.includes("[") || !text.includes("]")) return pairs;
  const stack: number[] = [];
  let i = 0;
  while (i < text.length) {
    const codeEnd = codeSpanEndAt.get(i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }
    const code = text.charCodeAt(i);
    if (code === 0x5c /* \ */ && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (code === 0x21 /* ! */ && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5b /* [ */) {
      stack.push(i);
      i += 2;
      continue;
    }
    if (code === 0x5b /* [ */) {
      stack.push(i);
      i += 1;
      continue;
    }
    if (code === 0x5d /* ] */) {
      if (stack.length > 0) {
        pairs.set(stack.pop()!, i);
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return pairs;
}

function unescapeBracketText(raw: string): string {
  if (!raw.includes("\\")) return raw.trim();
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "[" || next === "]" || next === "!" || next === "\\" || next === "(" || next === ")") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += raw[i];
  }
  return out.trim();
}

function findClosingInlineDelim(
  line: string,
  fromIdx: number,
  delim: "**" | "~~" | "*",
  codeSpanEndAt: ReadonlyMap<number, number>,
): number {
  const dLen = delim.length;
  const dChar = delim.charCodeAt(0);
  let p = fromIdx;
  while (p + dLen <= line.length) {
    const codeEnd = codeSpanEndAt.get(p);
    if (codeEnd !== undefined) {
      p = codeEnd;
      continue;
    }
    if (line.charCodeAt(p) === 0x5c /* \ */ && p + 1 < line.length) {
      p += 2;
      continue;
    }
    if (dLen === 2) {
      if (line.charCodeAt(p) === dChar && line.charCodeAt(p + 1) === dChar) {
        if (p > fromIdx && line[p - 1] !== " " && line[p - 1] !== "\t") {
          return p;
        }
      }
    } else {
      if (
        line.charCodeAt(p) === dChar &&
        (p + 1 >= line.length || line.charCodeAt(p + 1) !== dChar) &&
        (p === 0 || line.charCodeAt(p - 1) !== dChar)
      ) {
        if (p > fromIdx && line[p - 1] !== " " && line[p - 1] !== "\t") {
          return p;
        }
      }
    }
    p += 1;
  }
  return -1;
}

function applyInlineStyle(
  seg: InlineRichSegment,
  style: "bold" | "italic" | "strike",
): InlineRichSegment {
  if (seg.kind === "text") {
    return { kind: style, text: seg.text };
  }
  if (seg.kind === style) {
    return seg;
  }
  if (seg.kind === "bold") {
    return style === "italic" ? { ...seg, italic: true } : { ...seg, strike: true };
  }
  if (seg.kind === "italic") {
    return style === "bold" ? { ...seg, bold: true } : { ...seg, strike: true };
  }
  if (seg.kind === "strike") {
    return style === "bold" ? { ...seg, bold: true } : { ...seg, italic: true };
  }
  return { ...seg, [style]: true };
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (!t.includes("-")) return false;
  if (!t.includes("|")) return false;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (ch !== "|" && ch !== "-" && ch !== ":" && ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return true;
}

function isMarkdownTableBlock(blockLines: string[]): boolean {
  for (let i = 0; i + 1 < blockLines.length; i += 1) {
    if (blockLines[i].includes("|") && isTableSeparatorLine(blockLines[i + 1])) {
      return true;
    }
  }
  return false;
}

export function extractMarkdownTables(markdown: string): string[] {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const tables: string[] = [];
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!lines[i].includes("|") || !isTableSeparatorLine(lines[i + 1])) continue;
    let end = i + 2;
    while (end < lines.length && lines[end].trim() && lines[end].includes("|")) {
      end += 1;
    }
    tables.push(lines.slice(i, end).join("\n"));
    i = end - 1;
  }
  return tables;
}

const MAX_INLINE_FORMAT_DEPTH = 3;

function isFileSchemeAt(s: string, p: number): boolean {
  if (p < 0 || p + 7 > s.length) return false;
  const c0 = s.charCodeAt(p);
  if (c0 !== 0x66 /* f */ && c0 !== 0x46 /* F */) return false;
  const c1 = s.charCodeAt(p + 1);
  if (c1 !== 0x69 /* i */ && c1 !== 0x49 /* I */) return false;
  const c2 = s.charCodeAt(p + 2);
  if (c2 !== 0x6c /* l */ && c2 !== 0x4c /* L */) return false;
  const c3 = s.charCodeAt(p + 3);
  if (c3 !== 0x65 /* e */ && c3 !== 0x45 /* E */) return false;
  return (
    s.charCodeAt(p + 4) === 0x3a /* : */ &&
    s.charCodeAt(p + 5) === 0x2f /* / */ &&
    s.charCodeAt(p + 6) === 0x2f /* / */
  );
}

function isBareWinDriveAt(s: string, p: number, allowForwardSlash = false): boolean {
  if (p < 0 || p + 3 >= s.length) return false;
  const sep = s.charCodeAt(p + 2);
  if (sep !== 0x5c /* \ */ && (!allowForwardSlash || sep !== 0x2f /* / */)) return false;
  return (
    isAsciiLetter(s.charCodeAt(p)) &&
    s.charCodeAt(p + 1) === 0x3a /* : */ &&
    (p === 0 || (!isAsciiLetter(s.charCodeAt(p - 1)) && !isAsciiDigit(s.charCodeAt(p - 1))))
  );
}

function isBareUrlStopCode(code: number): boolean {
  return (
    code === 0x20 /* space */ ||
    code === 0x09 /* \t */ ||
    code === 0x0a /* \n */ ||
    code === 0x0d /* \r */ ||
    code === 0x5d /* ] */ ||
    code === 0x3e /* > */ ||
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x60 /* ` */ ||
    code === 0x2026 /* … */ ||
    code === 0xff0c /* ， */ ||
    code === 0x3002 /* 。 */ ||
    code === 0x3001 /* 、 */ ||
    code === 0xff09 /* ） */ ||
    code === 0xff1b /* ； */ ||
    code === 0xff1a /* ： */ ||
    code === 0x3011 /* 】 */ ||
    code === 0x300b /* 》 */ ||
    code === 0x201d /* ” */ ||
    code === 0x2019 /* ’ */
  );
}

function isTrailingBarePunctCode(code: number): boolean {
  return (
    code === 0x2e /* . */ ||
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x21 /* ! */ ||
    code === 0x3f /* ? */
  );
}

function scanBareTokenEnd(slice: string, start: number): number {
  let end = start;
  let parenDepth = 0;
  while (end < slice.length) {
    const code = slice.charCodeAt(end);
    if (code === 0x28 /* ( */) {
      parenDepth += 1;
      end += 1;
      continue;
    }
    if (code === 0x29 /* ) */) {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      end += 1;
      continue;
    }
    if (isBareUrlStopCode(code)) break;
    end += 1;
  }
  return end;
}

function parseInlineSegments(
  line: string,
  refDefs: ReadonlyMap<string, string>,
  collectedRefs: ParsedFileLinkRef[],
  seenKeys: Set<string>,
  depth = 0,
): { segments: InlineRichSegment[]; hasFileLink: boolean } {
  const segments: InlineRichSegment[] = [];
  let hasFileLink = false;
  let plainStart = 0;
  const codeSpanEndAt = findInlineCodeSpansLinear(line);
  const bracketPairs = computeBracketPairsLinear(line, codeSpanEndAt);
  const destCache = createInlineDestCache(line);
  let noCloseDoubleStarFrom = line.length;
  let noCloseDoubleTildeFrom = line.length;
  let noCloseSingleStarFrom = line.length;

  const pushPlain = (endIdx: number) => {
    if (endIdx <= plainStart) return;
    const slice = line.slice(plainStart, endIdx);
    // Single-pass linear O(n) scan anchored on `:` (required by both `file://` at +4 and `C:\` at +1).
    // Monotonically advances `scanPos` with zero full-slice lowercasing and zero per-iteration rescanning.
    let textStart = 0;
    let scanPos = 0;
    let tokenFloor = 0;
    while (scanPos < slice.length) {
      const colonIdx = slice.indexOf(":", scanPos);
      if (colonIdx === -1) break;

      let nextKind: "file" | "win" | null = null;
      let matchIdx = -1;
      if (colonIdx - 4 >= tokenFloor && isFileSchemeAt(slice, colonIdx - 4)) {
        nextKind = "file";
        matchIdx = colonIdx - 4;
      } else if (colonIdx - 1 >= tokenFloor && isBareWinDriveAt(slice, colonIdx - 1)) {
        nextKind = "win";
        matchIdx = colonIdx - 1;
      } else {
        scanPos = colonIdx + 1;
        continue;
      }

      const urlEnd = scanBareTokenEnd(slice, matchIdx + (nextKind === "file" ? 7 : 3));
      let trimEnd = urlEnd;
      while (trimEnd - matchIdx > 8 && isTrailingBarePunctCode(slice.charCodeAt(trimEnd - 1))) {
        trimEnd -= 1;
      }
      const rawBare = slice.slice(matchIdx, trimEnd);
      const parsed =
        nextKind === "file"
          ? parseFileLinkTarget(rawBare, { explicitLink: true, sourceType: "bare" })
          : (() => {
              const cand = parseFileLinkTarget(rawBare, { explicitLink: false, sourceType: "bare" });
              if (!cand) return null;
              const ext = fileExtensionLower(cand.path);
              const baseLower = fileBasenameCrossPlatform(cand.path).toLowerCase();
              return (ext && KNOWN_FILE_EXTENSIONS.has(ext)) || KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower)
                ? cand
                : null;
            })();
      if (parsed) {
        if (matchIdx > textStart) {
          segments.push({ kind: "text", text: slice.slice(textStart, matchIdx) });
        }
        hasFileLink = true;
        recordFileRef(parsed, collectedRefs, seenKeys);
        segments.push({ kind: "file-link", label: parsed.displayLabel, ref: parsed });
        textStart = trimEnd;
      }
      // Always advance monotonically past the scanned token; unmatched text stays coalesced in `textStart..`.
      tokenFloor = trimEnd;
      scanPos = trimEnd;
    }
    if (textStart < slice.length) {
      segments.push({ kind: "text", text: slice.slice(textStart) });
    }
  };

  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    // Escaped punctuation
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }

    // Inline code span `` `...` ``
    if (ch === "`") {
      const spanEnd = codeSpanEndAt.get(i);
      if (spanEnd !== undefined) {
        let ticks = 1;
        while (i + ticks < spanEnd && line[i + ticks] === "`") ticks += 1;
        pushPlain(i);
        const rawCode = line.slice(i + ticks, spanEnd - ticks);
        const trimmedCode = rawCode.trim();
        const fileRef = parseFileLinkTarget(trimmedCode, {
          explicitLink: false,
          sourceType: "inline-code",
        });
        if (fileRef) {
          hasFileLink = true;
          recordFileRef(fileRef, collectedRefs, seenKeys);
          segments.push({
            kind: "file-link",
            label: trimmedCode,
            ref: { ...fileRef, displayLabel: fileBasenameCrossPlatform(fileRef.path) || trimmedCode },
          });
        } else {
          segments.push({ kind: "code", text: rawCode });
        }
        i = spanEnd;
        plainStart = i;
        continue;
      }
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
      i += ticks;
      continue;
    }

    // Neutralize inline image `![alt](dest)`, full/collapsed reference image `![alt][ref]` / `![alt][]`,
    // and shortcut reference image `![alt]` -> plain text `[图片: alt]` (respecting escaped `\]`,
    // nested `[...]`, and code spans inside alt text). Defer slicing/unescaping alt until matched
    // so deeply nested `![...]` never causes O(n²) allocations.
    if (ch === "!" && i + 1 < line.length && line[i + 1] === "[") {
      const closeBracket = bracketPairs.get(i);
      if (closeBracket !== undefined) {
        let imgEnd = -1;
        if (closeBracket + 1 < line.length && line[closeBracket + 1] === "(") {
          const dest = parseLinkDestLinear(line, closeBracket + 1, destCache, { forImage: true });
          if (dest) imgEnd = dest.endIdx;
        } else if (closeBracket + 1 < line.length && line[closeBracket + 1] === "[") {
          const closeRef = bracketPairs.get(closeBracket + 1);
          if (closeRef !== undefined) imgEnd = closeRef + 1;
        } else if (refDefs.size > 0 && closeBracket - (i + 2) <= MAX_REF_LABEL_RAW_CHARS) {
          const shortcutKey = line.slice(i + 2, closeBracket).trim().replace(/\s+/g, " ").toLowerCase();
          if (shortcutKey && refDefs.has(shortcutKey)) imgEnd = closeBracket + 1;
        }
        if (imgEnd > i) {
          const alt = unescapeBracketText(line.slice(i + 2, closeBracket));
          pushPlain(i);
          segments.push({ kind: "text", text: alt ? `[图片: ${alt}]` : "[图片]" });
          i = imgEnd;
          plainStart = i;
          continue;
        }
      }
    }

    // Markdown link `[label](dest)` or reference link `[label][ref]` / `[label][]`
    if (ch === "[") {
      const closeBracket = bracketPairs.get(i);
      if (closeBracket !== undefined && closeBracket > i + 1) {
        if (closeBracket + 1 < line.length && line[closeBracket + 1] === "(") {
          const dest = parseLinkDestLinear(line, closeBracket + 1, destCache);
          if (dest) {
            const label = line.slice(i + 1, closeBracket);
            pushPlain(i);
            const cleanLabel = stripSimpleInlineMarkers(label);
            const fileRef = parseFileLinkTarget(dest.url, {
              explicitLink: true,
              label: cleanLabel,
              sourceType: "link",
            });
            if (fileRef) {
              hasFileLink = true;
              recordFileRef(fileRef, collectedRefs, seenKeys);
              segments.push({ kind: "file-link", label: cleanLabel || fileRef.displayLabel, ref: fileRef });
            } else if (isSafeHttpUrl(dest.url)) {
              segments.push({ kind: "external-link", label: cleanLabel || dest.url, url: dest.url.trim() });
            } else {
              // Unsafe scheme (javascript:, data:, etc.) or anchor: keep plain label text
              segments.push({ kind: "text", text: cleanLabel || label });
            }
            i = dest.endIdx;
            plainStart = i;
            continue;
          }
        } else if (refDefs.size > 0 && closeBracket + 1 < line.length && line[closeBracket + 1] === "[") {
          const closeRef = bracketPairs.get(closeBracket + 1);
          if (closeRef !== undefined) {
            const rawRefLen = closeRef - (closeBracket + 2);
            const keyLen = rawRefLen > 0 ? rawRefLen : closeBracket - (i + 1);
            if (keyLen <= MAX_REF_LABEL_RAW_CHARS) {
              const rawKey = rawRefLen > 0 ? line.slice(closeBracket + 2, closeRef) : line.slice(i + 1, closeBracket);
              const refKey = rawKey.trim().replace(/\s+/g, " ").toLowerCase();
              const resolvedUrl = refDefs.get(refKey);
              if (resolvedUrl) {
                const label = line.slice(i + 1, closeBracket);
                pushPlain(i);
                const cleanLabel = stripSimpleInlineMarkers(label);
                const fileRef = parseFileLinkTarget(resolvedUrl, {
                  explicitLink: true,
                  label: cleanLabel,
                  sourceType: "link",
                });
                if (fileRef) {
                  hasFileLink = true;
                  recordFileRef(fileRef, collectedRefs, seenKeys);
                  segments.push({ kind: "file-link", label: cleanLabel || fileRef.displayLabel, ref: fileRef });
                } else if (isSafeHttpUrl(resolvedUrl)) {
                  segments.push({ kind: "external-link", label: cleanLabel || resolvedUrl, url: resolvedUrl.trim() });
                } else {
                  segments.push({ kind: "text", text: cleanLabel || label });
                }
                i = closeRef + 1;
                plainStart = i;
                continue;
              }
            }
          }
        }
      }
    }

    // Bold `**...**` (supports nested inline code, file links, external links, and emphasis)
    if (
      ch === "*" &&
      i + 2 < line.length &&
      line[i + 1] === "*" &&
      line[i + 2] !== " " &&
      line[i + 2] !== "\t" &&
      i < noCloseDoubleStarFrom
    ) {
      const close = findClosingInlineDelim(line, i + 2, "**", codeSpanEndAt);
      if (close > i + 2) {
        const inner = line.slice(i + 2, close);
        pushPlain(i);
        if (
          depth < MAX_INLINE_FORMAT_DEPTH &&
          (inner.includes("[") ||
            inner.includes("`") ||
            inner.includes("*") ||
            inner.includes("~") ||
            inner.includes("://") ||
            inner.includes(":\\"))
        ) {
          const nested = parseInlineSegments(inner, refDefs, collectedRefs, seenKeys, depth + 1);
          if (nested.hasFileLink) hasFileLink = true;
          for (const childSeg of nested.segments) {
            segments.push(applyInlineStyle(childSeg, "bold"));
          }
        } else {
          segments.push({ kind: "bold", text: inner });
        }
        i = close + 2;
        plainStart = i;
        continue;
      }
      noCloseDoubleStarFrom = Math.min(noCloseDoubleStarFrom, i);
    }

    // Strikethrough `~~...~~` (supports nested inline code and file links)
    if (
      ch === "~" &&
      i + 2 < line.length &&
      line[i + 1] === "~" &&
      line[i + 2] !== " " &&
      line[i + 2] !== "\t" &&
      i < noCloseDoubleTildeFrom
    ) {
      const close = findClosingInlineDelim(line, i + 2, "~~", codeSpanEndAt);
      if (close > i + 2) {
        const inner = line.slice(i + 2, close);
        pushPlain(i);
        if (
          depth < MAX_INLINE_FORMAT_DEPTH &&
          (inner.includes("[") ||
            inner.includes("`") ||
            inner.includes("*") ||
            inner.includes("://") ||
            inner.includes(":\\"))
        ) {
          const nested = parseInlineSegments(inner, refDefs, collectedRefs, seenKeys, depth + 1);
          if (nested.hasFileLink) hasFileLink = true;
          for (const childSeg of nested.segments) {
            segments.push(applyInlineStyle(childSeg, "strike"));
          }
        } else {
          segments.push({ kind: "strike", text: inner });
        }
        i = close + 2;
        plainStart = i;
        continue;
      }
      noCloseDoubleTildeFrom = Math.min(noCloseDoubleTildeFrom, i);
    }

    // Italic `*...*` (single asterisk not followed by space; supports nested links & code)
    if (
      ch === "*" &&
      i + 1 < line.length &&
      line[i + 1] !== "*" &&
      line[i + 1] !== " " &&
      line[i + 1] !== "\t" &&
      i < noCloseSingleStarFrom
    ) {
      const close = findClosingInlineDelim(line, i + 1, "*", codeSpanEndAt);
      if (close > i + 1) {
        const inner = line.slice(i + 1, close);
        pushPlain(i);
        if (
          depth < MAX_INLINE_FORMAT_DEPTH &&
          (inner.includes("[") ||
            inner.includes("`") ||
            inner.includes("~") ||
            inner.includes("://") ||
            inner.includes(":\\"))
        ) {
          const nested = parseInlineSegments(inner, refDefs, collectedRefs, seenKeys, depth + 1);
          if (nested.hasFileLink) hasFileLink = true;
          for (const childSeg of nested.segments) {
            segments.push(applyInlineStyle(childSeg, "italic"));
          }
        } else {
          segments.push({ kind: "italic", text: inner });
        }
        i = close + 1;
        plainStart = i;
        continue;
      }
      noCloseSingleStarFrom = Math.min(noCloseSingleStarFrom, i);
    }

    i += 1;
  }

  pushPlain(line.length);
  return { segments, hasFileLink };
}

function stripSimpleInlineMarkers(label: string): string {
  let s = unescapeBracketText(label);
  if (s.startsWith("`") && s.endsWith("`") && s.length >= 2) {
    s = s.slice(1, -1);
  }
  if (s.startsWith("**") && s.endsWith("**") && s.length >= 4) {
    s = s.slice(2, -2);
  }
  return s.trim();
}

function recordFileRef(
  ref: ParsedFileLinkRef,
  list: ParsedFileLinkRef[],
  seenKeys: Set<string>,
): void {
  if (list.length >= MAX_FILE_REFS_PER_MESSAGE) return;
  const key = fileLinkDedupKey(ref);
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  list.push(ref);
}

function isHorizontalRuleLine(trimmed: string): boolean {
  if (trimmed.length < 3) return false;
  let marker = 0;
  let count = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09) continue;
    if (ch !== 0x2d /* - */ && ch !== 0x2a /* * */ && ch !== 0x5f /* _ */) return false;
    if (marker === 0) marker = ch;
    else if (marker !== ch) return false;
    count += 1;
  }
  return count >= 3;
}

function parseRichLine(
  rawLine: string,
  refDefs: ReadonlyMap<string, string>,
  collectedRefs: ParsedFileLinkRef[],
  seenKeys: Set<string>,
): { rich: RichMarkdownLine; hasFileLink: boolean } {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { rich: { kind: "blank", segments: [] }, hasFileLink: false };
  }
  if (isHorizontalRuleLine(trimmed)) {
    return { rich: { kind: "hr", segments: [] }, hasFileLink: false };
  }

  // ATX heading `# ...`
  let hLen = 0;
  while (hLen < trimmed.length && hLen < 6 && trimmed[hLen] === "#") hLen += 1;
  if (hLen > 0 && hLen < trimmed.length && trimmed[hLen] === " ") {
    const body = trimmed.slice(hLen + 1).trim();
    const { segments, hasFileLink } = parseInlineSegments(body, refDefs, collectedRefs, seenKeys);
    return { rich: { kind: "heading", level: hLen, segments }, hasFileLink };
  }

  // Blockquote `> ...`
  if (trimmed.startsWith(">")) {
    const body = trimmed.slice(1).trimStart();
    const { segments, hasFileLink } = parseInlineSegments(body, refDefs, collectedRefs, seenKeys);
    return { rich: { kind: "quote", segments }, hasFileLink };
  }

  // Unordered list `- `, `* `, `+ `
  const ulMatch = rawLine.match(/^(\s*)([-*+])\s+(.*)$/);
  if (ulMatch) {
    const indentLevel = Math.min(3, Math.floor((ulMatch[1] || "").length / 2));
    const { segments, hasFileLink } = parseInlineSegments(ulMatch[3] || "", refDefs, collectedRefs, seenKeys);
    return {
      rich: { kind: "list-item", level: indentLevel, marker: "•", segments },
      hasFileLink,
    };
  }

  // Ordered list `1. `
  const olMatch = rawLine.match(/^(\s*)(\d+[.)])\s+(.*)$/);
  if (olMatch) {
    const indentLevel = Math.min(3, Math.floor((olMatch[1] || "").length / 2));
    const { segments, hasFileLink } = parseInlineSegments(olMatch[3] || "", refDefs, collectedRefs, seenKeys);
    return {
      rich: { kind: "list-item", level: indentLevel, marker: olMatch[2], segments },
      hasFileLink,
    };
  }

  const { segments, hasFileLink } = parseInlineSegments(rawLine, refDefs, collectedRefs, seenKeys);
  return { rich: { kind: "paragraph", segments }, hasFileLink };
}

function requiresHostMarkdownRendering(lines: readonly string[]): boolean {
  let previousWasListItem = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const isListItem = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    const isTaskItem = /^(?:[-*+]|\d+[.)])\s+\[[ xX]\](?:\s|$)/.test(trimmed);
    const isIndentedContinuation =
      previousWasListItem &&
      /^(?:\t| {2,})\S/.test(line) &&
      !isListItem;
    const indented = line.startsWith("\t") || /^ {4,}\S/.test(line);
    if (isTaskItem || isIndentedContinuation || (indented && !isListItem)) return true;

    if (i > 0 && /^(?:=+|-+)$/.test(trimmed)) return true;

    if (
      /<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s|\/?>)/.test(line) ||
      /<!doctype\b|<!--/i.test(line)
    ) {
      return true;
    }
    if (/(?:<https?:\/\/|<mailto:)/i.test(line) || / {2}$/.test(line)) return true;

    let inCodeSpan = false;
    let escapeNext = false;
    let openBracket = -1;
    let linkDestinationDepth = 0;
    let linkDestinationPending = false;
    for (let p = 0; p < line.length; p += 1) {
      const ch = line[p];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === "\\") {
        escapeNext = true;
        continue;
      }
      if (ch === "`") {
        inCodeSpan = !inCodeSpan;
        continue;
      }
      if (inCodeSpan) continue;
      if (linkDestinationPending) {
        if (ch === "(") {
          linkDestinationDepth = 1;
          linkDestinationPending = false;
        } else if (!/\s/.test(ch)) {
          linkDestinationPending = false;
        } else {
          continue;
        }
      }
      if (linkDestinationDepth > 0) {
        if (ch === "(") linkDestinationDepth += 1;
        else if (ch === ")") linkDestinationDepth -= 1;
        continue;
      }
      if (
        ch === "_" &&
        openBracket < 0 &&
        !(
          /[A-Za-z0-9]/.test(line[p - 1] || "") &&
          /[A-Za-z0-9]/.test(line[p + 1] || "")
        )
      ) {
        return true;
      }
      if (
        ch === "[" &&
        line[p - 1] !== "!" &&
        line[p - 1] !== "]" &&
        line[p + 1] !== "^"
      ) {
        if (openBracket < 0) openBracket = p;
      } else if (
        ch === "]" &&
        openBracket >= 0
      ) {
        if (line[p + 1] === "(") {
          linkDestinationPending = true;
        } else if (line[p + 1] !== "[") {
          return true;
        }
        openBracket = -1;
      }
    }
    previousWasListItem = isListItem;
  }
  return false;
}

/**
 * Extract all unique file links and mentions from a Markdown string (skipping
 * fenced code blocks, images, and unsafe URL schemes) in linear O(n) time.
 */
export function extractFileLinksFromMarkdown(markdown: string): ParsedFileLinkRef[] {
  if (!markdown || markdown.length > MAX_PARSE_CHARS) return [];
  return splitMarkdownIntoInteractiveBlocks(markdown).fileRefs;
}

/**
 * Partition Markdown into interactive blocks:
 * - Fenced code blocks (`kind: "code"`) for per-block Copy Code + language header
 * - Safely representable text blocks (`kind: "rich"`) use native selectable
 *   React Native text, including inline file links/mentions.
 * - Complex Markdown & GFM table blocks (`kind: "markdown"`) are delegated to
 *   Paseo's host `<Markdown>` renderer (sanitized via `sanitizeMarkdownForPreview`)
 *
 * Also returns deduplicated `fileRefs` extracted from ALL non-fenced text
 * (including GFM tables!) for quick-tap file chips.
 */
export function splitMarkdownIntoInteractiveBlocks(
  markdown: string,
  options?: {
    extractCodeBlocksOnly?: boolean;
    /** Route paragraphs without file links to host Markdown instead of per-line rich text. */
    richOnlyForFileLinks?: boolean;
  },
): InteractiveMarkdownResult {
  if (!markdown) {
    return {
      blocks: [],
      fileRefs: [],
      hasCodeBlocks: false,
      hasInteractiveInlineLinks: false,
      plainRichLineCount: 0,
    };
  }
  if (markdown.length > MAX_PARSE_CHARS) {
    return {
      blocks: [{ kind: "markdown", markdown: sanitizeMarkdownForPreview(markdown) }],
      fileRefs: [],
      hasCodeBlocks: false,
      hasInteractiveInlineLinks: false,
      plainRichLineCount: 0,
    };
  }

  const normalized = markdown.replaceAll("\r\n", "\n").replace(/\n{3,}/g, "\n\n");
  const lines = normalized.split("\n");
  const refDefs = collectRefDefinitions(lines);

  type RawSeg =
    | { kind: "fence"; language: string; codeLines: string[]; rawLines: string[] }
    | { kind: "text"; lines: string[] };

  const rawSegments: RawSeg[] = [];
  let activeFence: { ch: "`" | "~"; len: number; language: string } | null = null;
  let fenceCodeLines: string[] = [];
  let fenceRawLines: string[] = [];
  let textLines: string[] = [];

  const flushText = () => {
    if (textLines.length > 0) {
      rawSegments.push({ kind: "text", lines: textLines });
      textLines = [];
    }
  };

  for (const line of lines) {
    if (!activeFence) {
      const open = parseFenceOpen(line);
      if (open) {
        flushText();
        activeFence = open;
        fenceCodeLines = [];
        fenceRawLines = [line];
      } else {
        textLines.push(line);
      }
    } else {
      fenceRawLines.push(line);
      if (isFenceClose(line, activeFence.ch, activeFence.len)) {
        rawSegments.push({
          kind: "fence",
          language: activeFence.language,
          codeLines: fenceCodeLines,
          rawLines: fenceRawLines,
        });
        activeFence = null;
        fenceCodeLines = [];
        fenceRawLines = [];
      } else {
        fenceCodeLines.push(line);
      }
    }
  }
  if (activeFence) {
    rawSegments.push({
      kind: "fence",
      language: activeFence.language,
      codeLines: fenceCodeLines,
      rawLines: fenceRawLines,
    });
  } else {
    flushText();
  }

  const blocks: InteractiveMarkdownBlock[] = [];
  const fileRefs: ParsedFileLinkRef[] = [];
  const seenKeys = new Set<string>();
  let hasCodeBlocks = false;
  let hasInteractiveInlineLinks = false;
  let plainRichLineCount = 0;
  let pendingMarkdownChunks: string[] = [];

  const flushPendingMarkdown = () => {
    if (pendingMarkdownChunks.length === 0) return;
    blocks.push({ kind: "markdown", markdown: pendingMarkdownChunks.join("\n\n") });
    pendingMarkdownChunks = [];
  };

  // Helper to batch adjacent `markdown` blocks in O(n) so plain messages remain a single `<Markdown>`
  const pushMarkdownChunk = (rawChunk: string) => {
    if (!rawChunk.trim()) return;
    const sanitized = sanitizeMarkdownForPreview(rawChunk);
    if (!sanitized.trim()) return;
    pendingMarkdownChunks.push(sanitized);
  };

  for (const seg of rawSegments) {
    if (seg.kind === "fence") {
      flushPendingMarkdown();
      hasCodeBlocks = true;
      blocks.push({
        kind: "code",
        language: seg.language,
        code: seg.codeLines.join("\n"),
        raw: seg.rawLines.join("\n"),
      });
      continue;
    }

    if (options?.extractCodeBlocksOnly) {
      pushMarkdownChunk(seg.lines.join("\n"));
      continue;
    }

    // Split text segment into blank-line-separated paragraphs/tables so tables keep
    // native GFM rendering while file-link paragraphs get directly tappable inline links.
    const groups: string[][] = [];
    let currentGroup: string[] = [];
    for (const line of seg.lines) {
      if (!line.trim()) {
        if (currentGroup.length > 0) {
          groups.push(currentGroup);
          currentGroup = [];
        }
      } else {
        currentGroup.push(line);
      }
    }
    if (currentGroup.length > 0) groups.push(currentGroup);

    for (const group of groups) {
      const nonRefDefLines = group.filter((l) => !/^\s*\[[^\]]+\]:\s*\S/.test(l));
      if (nonRefDefLines.length === 0) {
        // Keep non-file reference link definitions (e.g. https://) for `<Markdown>`,
        // while omitting pure file-link reference definitions already resolved inline.
        const keepForMarkdown = group.some((l) => {
          const idx = l.indexOf("]:");
          if (idx === -1) return false;
          const dest = l.slice(idx + 2).trim().split(/\s+/)[0] || "";
          return isSafeHttpUrl(dest);
        });
        if (keepForMarkdown) {
          pushMarkdownChunk(group.join("\n"));
        }
        continue;
      }

      if (isMarkdownTableBlock(nonRefDefLines)) {
        // Still extract file links from table cells so the quick-tap file chips include them!
        for (const rowLine of nonRefDefLines) {
          parseInlineSegments(rowLine, refDefs, fileRefs, seenKeys);
        }
        pushMarkdownChunk(group.join("\n"));
        continue;
      }

      const parsedLines: RichMarkdownLine[] = [];
      let groupHasFileLink = false;
      for (const line of nonRefDefLines) {
        const { rich, hasFileLink } = parseRichLine(line, refDefs, fileRefs, seenKeys);
        if (hasFileLink) groupHasFileLink = true;
        parsedLines.push(rich);
      }

      if (
        !requiresHostMarkdownRendering(nonRefDefLines) &&
        (groupHasFileLink || !options?.richOnlyForFileLinks)
      ) {
        flushPendingMarkdown();
        if (groupHasFileLink) {
          hasInteractiveInlineLinks = true;
        } else {
          plainRichLineCount += parsedLines.length;
        }
        const previous = blocks[blocks.length - 1];
        const allPlainSelectableLines = (lines: RichMarkdownLine[]) =>
          lines.length > 0 &&
          lines.some((line) => line.kind !== "blank") &&
          lines.every(
            (line) =>
              line.kind === "blank" ||
              line.kind === "heading" ||
              line.kind === "quote" ||
              line.kind === "list-item" ||
              line.kind === "paragraph",
          );
        if (
          previous?.kind === "rich" &&
          allPlainSelectableLines(previous.lines) &&
          allPlainSelectableLines(parsedLines) &&
          previous.lines.every((line) =>
            line.segments.every(
              (segment) => segment.kind !== "file-link" && segment.kind !== "external-link",
            ),
          ) &&
          parsedLines.every((line) =>
            line.segments.every(
              (segment) => segment.kind !== "file-link" && segment.kind !== "external-link",
            ),
          )
        ) {
          previous.lines.push({ kind: "blank", segments: [] }, ...parsedLines);
        } else {
          blocks.push({ kind: "rich", lines: parsedLines });
        }
      } else {
        pushMarkdownChunk(group.join("\n"));
      }
    }
  }

  flushPendingMarkdown();

  return {
    blocks,
    fileRefs,
    hasCodeBlocks,
    hasInteractiveInlineLinks,
    plainRichLineCount,
  };
}

// ─── Linear O(n) user-prompt file link parser ──────────────────────────────

function isPromptDelimiterCode(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */ ||
    code === 0x5b /* [ */ ||
    code === 0x5d /* ] */ ||
    code === 0x7b /* { */ ||
    code === 0x7d /* } */ ||
    code === 0x60 /* ` */ ||
    code === 0x2026 /* … */ ||
    code === 0xff0c /* ， */ ||
    code === 0x3002 /* 。 */ ||
    code === 0x3001 /* 、 */ ||
    code === 0xff08 /* （ */ ||
    code === 0xff09 /* ） */ ||
    code === 0xff1b /* ； */ ||
    code === 0xff1a /* ： */ ||
    code === 0xff01 /* ！ */ ||
    code === 0xff1f /* ？ */ ||
    code === 0x3010 /* 【 */ ||
    code === 0x3011 /* 】 */ ||
    code === 0x300a /* 《 */ ||
    code === 0x300b /* 》 */ ||
    code === 0x201c /* “ */ ||
    code === 0x201d /* ” */ ||
    code === 0x2018 /* ‘ */ ||
    code === 0x2019 /* ’ */
  );
}

function hasKnownFileBasename(filePath: string): boolean {
  const ext = fileExtensionLower(filePath);
  if (ext && KNOWN_FILE_EXTENSIONS.has(ext)) return true;
  const baseLower = fileBasenameCrossPlatform(filePath).toLowerCase();
  return KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower);
}

function parseBarePromptFileToken(rawToken: string): ParsedFileLinkRef | null {
  if (!rawToken || rawToken.length > 1024 || rawToken.includes("…")) return null;

  // Reject any non-file URL scheme (`https://`, `http://`, `vscode://`, `javascript:`, `data:`, etc.)
  const schemeSep = rawToken.indexOf("://");
  if (schemeSep >= 0) {
    if (schemeSep === 4 && isFileSchemeAt(rawToken, 0)) {
      return parseFileLinkTarget(rawToken, { explicitLink: true, sourceType: "bare" });
    }
    return null;
  }

  if (hasObfuscatedUnsafeScheme(rawToken)) return null;
  if (detectScheme(rawToken) !== null) return null;

  // Require a path separator (`/` or `\`) for bare prose tokens so words like `Node.js` or `v0.2.1`
  // never falsely linkify while relative (`docs/guide.md`), POSIX (`/a/b.ts`), home (`~/a.md`),
  // and Windows (`C:\a\b.ts`, `C:/a/b.ts`) paths all work cleanly.
  if (!rawToken.includes("/") && !rawToken.includes("\\")) return null;

  const cand = parseFileLinkTarget(rawToken, { explicitLink: false, sourceType: "bare" });
  if (!cand) return null;
  return hasKnownFileBasename(cand.path) ? cand : null;
}

function isUnsafeSchemeDestination(rawUrl: string): boolean {
  let token = (rawUrl ?? "").trim();
  if (!token) return false;
  if (token.startsWith("<") && token.endsWith(">") && token.length > 2) {
    token = token.slice(1, -1).trim();
  }
  if (!token) return false;
  if (hasObfuscatedUnsafeScheme(token)) return true;
  const scheme = detectScheme(token);
  return scheme !== null && UNSAFE_URL_SCHEMES.has(scheme);
}

function findPromptTokenCandidate(
  slice: string,
  tokStart: number,
  tokEnd: number,
): { start: number; end: number; ref: ParsedFileLinkRef } | null {
  let start = tokStart;
  let end = tokEnd;

  // Never linkify a token cut off by an ellipsis (`…`, e.g., collapsed prompt preview)
  if (tokEnd < slice.length && slice.charCodeAt(tokEnd) === 0x2026 /* … */) {
    return null;
  }

  // Strip balanced/unmatched leading `(` and trailing punctuation (preserving `(line)` suffixes)
  // in strictly O(end - start) single-pass time.
  while (start < end && slice.charCodeAt(start) === 0x28 /* ( */) {
    start += 1;
  }
  let netParenDepth: number | null = null;
  while (end > start) {
    const code = slice.charCodeAt(end - 1);
    if (isTrailingBarePunctCode(code) || code === 0x3a /* : */) {
      end -= 1;
      continue;
    }
    if (code === 0x29 /* ) */) {
      // Keep `)` only if matched by an earlier `(` inside `start..end-1`
      if (netParenDepth === null) {
        let depth = 0;
        for (let k = start; k < end; k += 1) {
          const c = slice.charCodeAt(k);
          if (c === 0x28) depth += 1;
          else if (c === 0x29) depth -= 1;
        }
        netParenDepth = depth;
      }
      if (netParenDepth < 0) {
        end -= 1;
        netParenDepth += 1;
        continue;
      }
    }
    break;
  }
  if (end - start < 3) return null;

  const fullToken = slice.slice(start, end);

  // Check if token contains `://` (possibly prefixed by non-ASCII CJK text like `请看file:///C:/a.ts`)
  const schemeIdx = fullToken.indexOf("://");
  if (schemeIdx >= 0) {
    if (schemeIdx >= 4 && isFileSchemeAt(fullToken, schemeIdx - 4)) {
      const fileRelStart = schemeIdx - 4;
      if (fileRelStart === 0 || fullToken.charCodeAt(fileRelStart - 1) > 0x7f) {
        const ref = parseBarePromptFileToken(fullToken.slice(fileRelStart));
        if (ref) {
          return { start: start + fileRelStart, end, ref };
        }
      }
    }
    // Non-file scheme URL (e.g. `https://github.com/org/repo/README.md`) -> never linkify sub-paths
    return null;
  }

  // Handle CJK prose glued directly before an ASCII path (`请看server/a.ts`, `看C:\a\b.ts`, `看~/a.md`, `看/a/b.ts`)
  if (slice.charCodeAt(start) > 0x7f) {
    let asciiStart = start;
    while (asciiStart < end && slice.charCodeAt(asciiStart) > 0x7f) {
      asciiStart += 1;
    }
    if (asciiStart > start && asciiStart < end) {
      const firstAscii = slice.charCodeAt(asciiStart);
      if (firstAscii === 0x2f /* / */ || firstAscii === 0x5c /* \ */) {
        const nextIsAscii = asciiStart + 1 < end && slice.charCodeAt(asciiStart + 1) <= 0x7f;
        if (firstAscii === 0x2f /* / */ && nextIsAscii) {
          const posixRef = parseBarePromptFileToken(slice.slice(asciiStart, end));
          if (posixRef) return { start: asciiStart, end, ref: posixRef };
        }
        const fullRef = parseBarePromptFileToken(fullToken);
        if (fullRef) return { start, end, ref: fullRef };
        const suffixSlashRef = parseBarePromptFileToken(slice.slice(asciiStart, end));
        if (suffixSlashRef) return { start: asciiStart, end, ref: suffixSlashRef };
        return null;
      }
      // CJK prefix followed by ASCII path (`请看docs/guide.md`, `打开C:\Work\a.ts`, `看~/todo.md`, `看./a.ts`)
      const suffixRef = parseBarePromptFileToken(slice.slice(asciiStart, end));
      if (suffixRef) return { start: asciiStart, end, ref: suffixRef };
    }
  }

  const directRef = parseBarePromptFileToken(fullToken);
  if (directRef) return { start, end, ref: directRef };
  return null;
}

/**
 * Linear O(n) parser for user prompt messages that preserves verbatim text,
 * newlines, layout, and native selection while converting mentioned file paths
 * (Markdown links, reference links, inline code `` `path#L...` ``, bare
 * `file://` URLs, Windows paths, POSIX paths, home paths, and relative paths)
 * into tappable file-link segments. Skips fenced code blocks, images, slash
 * commands, external http(s) URLs, directory mentions, and unsafe schemes.
 */
export function parsePromptFileLinkSegments(promptText: string): PromptFileLinkResult {
  if (!promptText) {
    return { segments: [], fileRefs: [], hasFileLink: false };
  }
  if (promptText.length > MAX_PARSE_CHARS) {
    return {
      segments: [{ kind: "text", text: promptText }],
      fileRefs: [],
      hasFileLink: false,
    };
  }

  const normalized = promptText.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  const refDefs = collectRefDefinitions(lines);

  const segments: PromptTextSegment[] = [];
  const plainBuf: string[] = [];
  const fileRefs: ParsedFileLinkRef[] = [];
  const seenKeys = new Set<string>();
  let hasFileLink = false;

  const pushText = (s: string) => {
    if (s) plainBuf.push(s);
  };
  const flushText = () => {
    if (plainBuf.length === 0) return;
    segments.push({ kind: "text", text: plainBuf.join("") });
    plainBuf.length = 0;
  };
  const pushFileLink = (text: string, ref: ParsedFileLinkRef, isCode = false) => {
    flushText();
    hasFileLink = true;
    recordFileRef(ref, fileRefs, seenKeys);
    segments.push(isCode ? { kind: "file-link", text, ref, isCode: true } : { kind: "file-link", text, ref });
  };

  const scanPromptPlainSlice = (slice: string) => {
    if (!slice) return;
    let textStart = 0;
    let p = 0;
    while (p < slice.length) {
      const firstCode = slice.charCodeAt(p);
      // Unmatched `)` (parenDepth === 0) can never start a token; advance immediately to guarantee progress.
      if (isPromptDelimiterCode(firstCode) || firstCode === 0x29 /* ) */) {
        p += 1;
        continue;
      }
      const tokStart = p;
      let parenDepth = 0;
      while (p < slice.length) {
        const code = slice.charCodeAt(p);
        if (code === 0x28 /* ( */) {
          parenDepth += 1;
          p += 1;
          continue;
        }
        if (code === 0x29 /* ) */) {
          if (parenDepth === 0) break;
          parenDepth -= 1;
          p += 1;
          continue;
        }
        if (isPromptDelimiterCode(code)) break;
        p += 1;
      }
      if (p === tokStart) {
        p += 1;
        continue;
      }
      const tokEnd = p;
      const found = findPromptTokenCandidate(slice, tokStart, tokEnd);
      if (found) {
        if (found.start > textStart) {
          pushText(slice.slice(textStart, found.start));
        }
        pushFileLink(slice.slice(found.start, found.end), found.ref);
        textStart = found.end;
      }
    }
    if (textStart < slice.length) {
      pushText(slice.slice(textStart));
    }
  };

  let activeFence: { ch: "`" | "~"; len: number } | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (lineIdx > 0) pushText("\n");
    const line = lines[lineIdx];

    if (!activeFence) {
      const open = parseFenceOpen(line);
      if (open) {
        activeFence = { ch: open.ch, len: open.len };
        pushText(line);
        continue;
      }
    } else {
      pushText(line);
      if (isFenceClose(line, activeFence.ch, activeFence.len)) {
        activeFence = null;
      }
      continue;
    }

    // Reference definition lines stay plain text
    if (/^\s*\[[^\]]+\]:\s*\S/.test(line)) {
      pushText(line);
      continue;
    }

    const codeSpanEndAt = findInlineCodeSpansLinear(line);
    const bracketPairs = computeBracketPairsLinear(line, codeSpanEndAt);
    const destCache = createInlineDestCache(line);

    let plainStart = 0;
    let i = 0;
    while (i < line.length) {
      const ch = line[i];

      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }

      // Inline code span `` `...` ``
      if (ch === "`") {
        const spanEnd = codeSpanEndAt.get(i);
        if (spanEnd !== undefined) {
          let ticks = 1;
          while (i + ticks < spanEnd && line[i + ticks] === "`") ticks += 1;
          const rawCode = line.slice(i + ticks, spanEnd - ticks);
          const trimmedCode = rawCode.trim();
          const fileRef =
            trimmedCode && !trimmedCode.includes("…")
              ? parseFileLinkTarget(trimmedCode, { explicitLink: false, sourceType: "inline-code" })
              : null;
          if (fileRef) {
            if (i > plainStart) scanPromptPlainSlice(line.slice(plainStart, i));
            pushFileLink(
              trimmedCode,
              { ...fileRef, displayLabel: fileBasenameCrossPlatform(fileRef.path) || trimmedCode },
              true,
            );
            i = spanEnd;
            plainStart = i;
            continue;
          }
          // Non-file code span stays untouched plain text (never bare-scanned inside backticks)
          if (i > plainStart) scanPromptPlainSlice(line.slice(plainStart, i));
          pushText(line.slice(i, spanEnd));
          i = spanEnd;
          plainStart = i;
          continue;
        }
        let ticks = 1;
        while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
        i += ticks;
        continue;
      }

      // Skip images (`![alt](dest)` / `![alt][ref]` / `![alt]`) completely so their targets never become file links
      if (ch === "!" && i + 1 < line.length && line[i + 1] === "[") {
        const closeBracket = bracketPairs.get(i);
        if (closeBracket !== undefined) {
          let imgEnd = -1;
          if (closeBracket + 1 < line.length && line[closeBracket + 1] === "(") {
            const dest = parseLinkDestLinear(line, closeBracket + 1, destCache, { forImage: true });
            if (dest) imgEnd = dest.endIdx;
          } else if (closeBracket + 1 < line.length && line[closeBracket + 1] === "[") {
            const closeRef = bracketPairs.get(closeBracket + 1);
            if (closeRef !== undefined) imgEnd = closeRef + 1;
          } else if (refDefs.size > 0 && closeBracket - (i + 2) <= MAX_REF_LABEL_RAW_CHARS) {
            const shortcutKey = line.slice(i + 2, closeBracket).trim().replace(/\s+/g, " ").toLowerCase();
            if (shortcutKey && refDefs.has(shortcutKey)) imgEnd = closeBracket + 1;
          }
          if (imgEnd > i) {
            if (i > plainStart) scanPromptPlainSlice(line.slice(plainStart, i));
            pushText(line.slice(i, imgEnd));
            i = imgEnd;
            plainStart = i;
            continue;
          }
        }
      }

      // Markdown link `[label](dest)` or reference link `[label][ref]` / `[label][]`
      // Skip code-style indexed calls like `handlers[idx](event)` where `[` is immediately preceded by an identifier char.
      if (ch === "[" && (i === 0 || !isAsciiIdentChar(line.charCodeAt(i - 1)))) {
        const closeBracket = bracketPairs.get(i);
        if (closeBracket !== undefined && closeBracket > i + 1) {
          let resolvedUrl: string | null = null;
          let linkEnd = -1;
          if (closeBracket + 1 < line.length && line[closeBracket + 1] === "(") {
            const dest = parseLinkDestLinear(line, closeBracket + 1, destCache);
            if (dest) {
              resolvedUrl = dest.url;
              linkEnd = dest.endIdx;
            }
          } else if (refDefs.size > 0 && closeBracket + 1 < line.length && line[closeBracket + 1] === "[") {
            const closeRef = bracketPairs.get(closeBracket + 1);
            if (closeRef !== undefined) {
              const rawRefLen = closeRef - (closeBracket + 2);
              const keyLen = rawRefLen > 0 ? rawRefLen : closeBracket - (i + 1);
              if (keyLen <= MAX_REF_LABEL_RAW_CHARS) {
                const rawKey =
                  rawRefLen > 0 ? line.slice(closeBracket + 2, closeRef) : line.slice(i + 1, closeBracket);
                const refKey = rawKey.trim().replace(/\s+/g, " ").toLowerCase();
                const foundUrl = refDefs.get(refKey);
                if (foundUrl) {
                  resolvedUrl = foundUrl;
                  linkEnd = closeRef + 1;
                }
              }
            }
          }
          if (resolvedUrl !== null && linkEnd > i) {
            const label = line.slice(i + 1, closeBracket);
            if (i > plainStart) scanPromptPlainSlice(line.slice(plainStart, i));
            const cleanLabel = stripSimpleInlineMarkers(label);
            const fileRef =
              !resolvedUrl.includes("…")
                ? parseFileLinkTarget(resolvedUrl, {
                    explicitLink: true,
                    label: cleanLabel,
                    sourceType: "link",
                  })
                : null;
            if (fileRef) {
              const lineBadge = formatLineRangeBadge(fileRef.lineStart, fileRef.lineEnd);
              const baseText = cleanLabel || fileRef.displayLabel;
              const alreadyHasLine =
                Boolean(lineBadge) &&
                (baseText.includes(lineBadge) || baseText.includes(`:${fileRef.lineStart}`));
              pushFileLink(
                lineBadge && !alreadyHasLine ? `${baseText} (${lineBadge})` : baseText,
                fileRef,
              );
            } else if (isUnsafeSchemeDestination(resolvedUrl)) {
              // Unsafe scheme (javascript:, data:, vbscript:, HTML-entity obfuscated): neutralize payload to label text
              pushText(cleanLabel || label);
            } else {
              // Non-file span (external http(s) link, anchor, or code expression): preserve exact verbatim text
              pushText(line.slice(i, linkEnd));
            }
            i = linkEnd;
            plainStart = i;
            continue;
          }
        }
      }

      i += 1;
    }

    if (plainStart < line.length) {
      scanPromptPlainSlice(line.slice(plainStart));
    }
  }

  flushText();
  return { segments, fileRefs, hasFileLink };
}

/**
 * Extract all unique previewable file references from a user prompt message
 * (including bare POSIX/home/relative paths in addition to Markdown links,
 * inline code, `file://`, and Windows paths) in linear O(n) time.
 */
export function extractPromptFileLinks(promptText: string): ParsedFileLinkRef[] {
  if (!promptText || promptText.length > MAX_PARSE_CHARS) return [];
  return parsePromptFileLinkSegments(promptText).fileRefs;
}
