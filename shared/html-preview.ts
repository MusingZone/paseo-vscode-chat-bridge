const MAX_HTML_PREVIEW_CHARS = 262_144;

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "body",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "summary",
]);

const DANGEROUS_BLOCK_TAGS = new Set([
  "applet",
  "canvas",
  "embed",
  "head",
  "iframe",
  "math",
  "noscript",
  "object",
  "script",
  "style",
  "svg",
  "template",
]);

interface HtmlTag {
  name: string;
  attrs: string;
  closing: boolean;
  selfClosing: boolean;
  end: number;
}

interface HtmlLink {
  href: string | null;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function parseHtmlTag(source: string, start: number): HtmlTag | null {
  if (source[start] !== "<") return null;
  let i = start + 1;
  while (i < source.length && isAsciiWhitespace(source.charCodeAt(i))) i += 1;
  let closing = false;
  if (source[i] === "/") {
    closing = true;
    i += 1;
    while (i < source.length && isAsciiWhitespace(source.charCodeAt(i))) i += 1;
  }
  const nameStart = i;
  while (i < source.length) {
    const code = source.charCodeAt(i);
    const isName =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d;
    if (!isName) break;
    i += 1;
  }
  if (i === nameStart) return null;
  const rawName = source.slice(nameStart, i);
  const attrsStart = i;
  let quote = "";
  let end = -1;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      end = i + 1;
      break;
    }
  }
  if (end < 0) return null;
  let attrsEnd = end - 1;
  while (attrsEnd > attrsStart && isAsciiWhitespace(source.charCodeAt(attrsEnd - 1))) attrsEnd -= 1;
  let selfClosing = false;
  if (attrsEnd > attrsStart && source[attrsEnd - 1] === "/") {
    selfClosing = true;
    attrsEnd -= 1;
  }
  return {
    name: rawName.toLowerCase(),
    attrs: source.slice(attrsStart, attrsEnd),
    closing,
    selfClosing,
    end,
  };
}

function readHtmlAttribute(attrs: string, wantedName: string): string | null {
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && isAsciiWhitespace(attrs.charCodeAt(i))) i += 1;
    const start = i;
    while (i < attrs.length) {
      const code = attrs.charCodeAt(i);
      if (
        isAsciiWhitespace(code) ||
        code === 0x3d ||
        code === 0x2f ||
        code === 0x3e
      ) {
        break;
      }
      i += 1;
    }
    if (i === start) {
      i += 1;
      continue;
    }
    const name = attrs.slice(start, i).toLowerCase();
    while (i < attrs.length && isAsciiWhitespace(attrs.charCodeAt(i))) i += 1;
    let value = "";
    if (attrs[i] === "=") {
      i += 1;
      while (i < attrs.length && isAsciiWhitespace(attrs.charCodeAt(i))) i += 1;
      const quote = attrs[i] === '"' || attrs[i] === "'" ? attrs[i] : "";
      if (quote) {
        i += 1;
        const valueStart = i;
        while (i < attrs.length && attrs[i] !== quote) i += 1;
        value = attrs.slice(valueStart, i);
        if (attrs[i] === quote) i += 1;
      } else {
        const valueStart = i;
        while (i < attrs.length && !isAsciiWhitespace(attrs.charCodeAt(i))) i += 1;
        value = attrs.slice(valueStart, i);
      }
    }
    if (name === wantedName) return value;
  }
  return null;
}

function decodeHtmlTextEntity(entity: string): string | null {
  const named: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: "\u00a0",
    quot: '"',
  };
  const clean = entity.trim();
  if (!clean.startsWith("#")) {
    return named[clean.toLowerCase()] ?? null;
  }
  const hex = clean[1]?.toLowerCase() === "x";
  const digits = clean.slice(hex ? 2 : 1);
  if (!digits || (hex ? /[^0-9a-f]/i : /[^0-9]/).test(digits)) return null;
  const codePoint = Number.parseInt(digits, hex ? 16 : 10);
  if (
    !Number.isSafeInteger(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return null;
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntities(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const amp = input.indexOf("&", i);
    if (amp < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(";", amp + 1);
    if (semi < 0 || semi - amp > 24) {
      out += "&";
      i = amp + 1;
      continue;
    }
    const decoded = decodeHtmlTextEntity(input.slice(amp + 1, semi));
    if (decoded !== null) {
      out += decoded;
    } else {
      out += input.slice(amp, semi + 1);
    }
    i = semi + 1;
  }
  return out;
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function sanitizeHtmlHref(rawHref: string | null): string | null {
  const decoded = decodeHtmlEntities(rawHref ?? "").trim();
  if (!decoded || hasControlCharacters(decoded)) return null;
  const lower = decoded.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:")
  ) {
    return null;
  }
  if (decoded.startsWith("//")) return null;
  const windowsDrive = /^[A-Za-z]:[\\/]/.test(decoded);
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(decoded) &&
    !/^https?:/i.test(decoded) &&
    !/^file:/i.test(decoded) &&
    !windowsDrive
  ) {
    return null;
  }
  if (decoded.startsWith("#")) return null;
  return decoded.replaceAll("\\", "\\\\").replaceAll(")", "\\)");
}

function escapeMarkdownText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" || ch === "[" || ch === "]" || ch === "<" || ch === ">") {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function skipDangerousBlock(source: string, tag: HtmlTag): number {
  let depth = 1;
  let i = tag.end;
  while (i < source.length) {
    const next = source.indexOf("<", i);
    if (next < 0) return source.length;
    const nested = parseHtmlTag(source, next);
    if (!nested) {
      i = next + 1;
      continue;
    }
    if (nested.name === tag.name) {
      depth += nested.closing ? -1 : nested.selfClosing ? 0 : 1;
      if (depth <= 0) return nested.end;
    }
    i = nested.end;
  }
  return source.length;
}

function findClosingHtmlTag(
  source: string,
  name: string,
  start: number,
): { start: number; tag: HtmlTag } | null {
  let i = start;
  while (i < source.length) {
    const next = source.indexOf("<", i);
    if (next < 0) return null;
    const tag = parseHtmlTag(source, next);
    if (!tag) {
      i = next + 1;
      continue;
    }
    if (tag.closing && tag.name === name) return { start: next, tag };
    i = tag.end;
  }
  return null;
}

function plainTextFromHtmlFragment(fragment: string): string {
  let out = "";
  let i = 0;
  while (i < fragment.length) {
    const next = fragment.indexOf("<", i);
    if (next < 0) {
      out += fragment.slice(i);
      break;
    }
    out += fragment.slice(i, next);
    const tag = parseHtmlTag(fragment, next);
    if (!tag) {
      out += " ";
      i = next + 1;
      continue;
    }
    if (tag.name === "br" || BLOCK_TAGS.has(tag.name) || tag.name === "li") out += "\n";
    i = tag.end;
  }
  return decodeHtmlEntities(out).replace(/\u00a0/g, " ");
}

function closeLink(out: string[], link: HtmlLink | undefined): void {
  if (!link) return;
  if (link.href) {
    out.push(`](${link.href})`);
  } else {
    out.push("]");
  }
}

function normalizeConvertedMarkdown(value: string): string {
  const lines = value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(/\u00a0/g, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, "").replace(/^[ \t]+$/g, ""));
  const compact: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (!line) {
      blankRun += 1;
      if (blankRun <= 2) compact.push("");
      continue;
    }
    blankRun = 0;
    compact.push(line);
  }
  while (compact[0] === "") compact.shift();
  while (compact[compact.length - 1] === "") compact.pop();
  return compact.join("\n");
}

export function looksLikeHtmlDocument(input: string): boolean {
  const fenced = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  for (const line of input.slice(0, 16_384).split(/\r?\n/)) {
    const trimmedStart = line.replace(/^ {0,3}/, "");
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLength = open[1].length;
        continue;
      }
      fenced.push(line);
      continue;
    }
    let run = 0;
    while (run < trimmedStart.length && trimmedStart[run] === fenceChar) run += 1;
    if (run >= fenceLength && trimmedStart.slice(run).trim() === "") {
      fenceChar = null;
      fenceLength = 0;
    }
  }
  const sample = fenced.join("\n").toLowerCase();
  if (sample.includes("<!doctype html") || sample.includes("<html")) return true;
  let structuralTags = 0;
  for (const tag of ["<body", "<main", "<section", "<article", "<div", "<table", "<ul", "<ol", "<h1", "<p"]) {
    if (sample.includes(tag)) structuralTags += 1;
  }
  return structuralTags >= 2;
}

/**
 * Convert inert HTML into a compact Markdown reading preview.
 *
 * Active and externally fetched content is never represented: scripts, styles,
 * SVG/canvas/iframes/objects are removed, images become alt text, and only
 * HTTP(S), `file:` or relative local file links remain clickable.
 */
export function htmlToSafeMarkdown(input: string): string {
  const truncatedAtCap = input.length > MAX_HTML_PREVIEW_CHARS;
  const source = truncatedAtCap
    ? input.slice(0, MAX_HTML_PREVIEW_CHARS)
    : input;
  const out: string[] = [];
  const links: HtmlLink[] = [];
  let i = 0;
  let orderedListDepth = 0;
  const orderedListCounters: number[] = [];

  while (i < source.length) {
    const next = source.indexOf("<", i);
    if (next < 0) {
      out.push(escapeMarkdownText(decodeHtmlEntities(source.slice(i))));
      break;
    }
    if (next > i) {
      out.push(escapeMarkdownText(decodeHtmlEntities(source.slice(i, next))));
    }
    if (source.startsWith("<!--", next)) {
      const close = source.indexOf("-->", next + 4);
      i = close >= 0 ? close + 3 : source.length;
      continue;
    }
    if (source.startsWith("<!", next) || source.startsWith("<?", next)) {
      const close = source.indexOf(">", next + 2);
      i = close >= 0 ? close + 1 : source.length;
      continue;
    }
    const tag = parseHtmlTag(source, next);
    if (!tag) {
      out.push(" ");
      i = next + 1;
      continue;
    }
    if (!tag.closing && DANGEROUS_BLOCK_TAGS.has(tag.name) && !tag.selfClosing) {
      i = skipDangerousBlock(source, tag);
      continue;
    }
    if (DANGEROUS_BLOCK_TAGS.has(tag.name)) {
      i = tag.end;
      continue;
    }

    const name = tag.name;
    if (name === "pre") {
      if (tag.closing) {
        i = tag.end;
        continue;
      }
      const closeTag = findClosingHtmlTag(source, "pre", tag.end);
      if (closeTag) {
        const body = source.slice(tag.end, closeTag.start);
        const code = plainTextFromHtmlFragment(body).trimEnd();
        out.push(`\n\n\`\`\`\n${code.replaceAll("\`\`\`", "\\`\\`\\`")}\n\`\`\`\n\n`);
        i = closeTag.tag.end;
        continue;
      }
    }

    if (name === "a") {
      if (tag.closing) {
        closeLink(out, links.pop());
      } else {
        const href = sanitizeHtmlHref(readHtmlAttribute(tag.attrs, "href"));
        links.push({ href });
        out.push("[");
      }
    } else if (name === "img") {
      const alt = decodeHtmlEntities(readHtmlAttribute(tag.attrs, "alt") ?? "").trim();
      if (alt) out.push(` [图片：${escapeMarkdownText(alt)}] `);
    } else if (name === "br") {
      out.push("  \n");
    } else if (name === "hr") {
      out.push("\n\n---\n\n");
    } else if (name.length === 2 && name[0] === "h" && name[1] >= "1" && name[1] <= "6") {
      out.push(tag.closing ? "\n\n" : `\n\n${"#".repeat(Number(name[1]))} `);
    } else if (name === "strong" || name === "b") {
      out.push("**");
    } else if (name === "em" || name === "i") {
      out.push("*");
    } else if (name === "del" || name === "s" || name === "strike") {
      out.push("~~");
    } else if (name === "code") {
      out.push("`");
    } else if (name === "blockquote") {
      out.push(tag.closing ? "\n\n" : "\n\n> ");
    } else if (name === "ol") {
      if (tag.closing) {
        orderedListCounters.pop();
        orderedListDepth = Math.max(0, orderedListDepth - 1);
        out.push("\n");
      } else {
        orderedListDepth += 1;
        orderedListCounters.push(0);
        out.push("\n");
      }
    } else if (name === "ul") {
      out.push(tag.closing ? "\n" : "\n");
    } else if (name === "li") {
      if (tag.closing) {
        out.push("\n");
      } else if (orderedListDepth > 0 && orderedListCounters.length > 0) {
        const idx = orderedListCounters.length - 1;
        orderedListCounters[idx] += 1;
        out.push(`\n${"  ".repeat(Math.max(0, orderedListDepth - 1))}${orderedListCounters[idx]}. `);
      } else {
        out.push("\n- ");
      }
    } else if (name === "table") {
      out.push(tag.closing ? "\n\n" : "\n\n");
    } else if (name === "tr") {
      out.push(tag.closing ? "\n" : "\n");
    } else if (name === "th" || name === "td") {
      out.push(tag.closing ? " · " : "");
    } else if (BLOCK_TAGS.has(name) || name === "dl" || name === "dt" || name === "dd") {
      out.push(tag.closing ? "\n\n" : "\n");
    }
    i = tag.end;
  }

  while (links.length > 0) closeLink(out, links.pop());
  const markdown = normalizeConvertedMarkdown(out.join("")) || "（页面没有可安全渲染的文本内容）";
  return truncatedAtCap
    ? `${markdown}\n\n> HTML 内容超过 256K 字符，预览已截断；请切换源码查看当前文件分页窗口。`
    : markdown;
}
