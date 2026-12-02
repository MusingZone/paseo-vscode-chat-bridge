/**
 * Pure Markdown safety preprocessor for Paseo's host `<Markdown>` renderer.
 *
 * Paseo 0.17.4's `MarkdownRenderer` (`@getpaseo/plugin/client/ui`) natively
 * renders GFM headings, emphasis, links, ordered/unordered lists, fenced code
 * blocks, and tables across web, iOS, and Android. However, its `useMarkdownSource`
 * hook decodes `http(s)://`, `data:`, and `blob:` Markdown images.
 *
 * This module neutralizes ALL CommonMark/GFM image forms (inline, nested alt
 * brackets, escaped `]`, code spans in alt, multi-line alt/dest, full/collapsed/
 * shortcut reference images, and raw HTML `<img ...>`), raw HTML tags/comments,
 * and unsafe URL schemes outside code spans and fenced code blocks before handing
 * Markdown to `<Markdown>`, guaranteeing zero remote/inline image fetches and
 * zero HTML injection while keeping genuine GFM structure intact.
 *
 * Complexity & stack safety:
 * - Zero regular expressions (immune to Hermes "Maximum regex stack depth reached").
 * - Pre-tokenizes inline code spans and bracket pairs in single O(n) passes and
 *   uses monotonic lookahead caches for HTML comments/tags and link destinations,
 *   keeping worst-case runtime linear O(n) even on adversarial inputs up to 1 MiB.
 * - Rejects documents larger than SANITIZE_MAX_CHARS (1 MiB) and caps fenced code
 *   delimiters at MAX_FENCE_LEN (20).
 */

/** Maximum Markdown document size to process; larger inputs are rejected. */
const SANITIZE_MAX_CHARS = 1_048_576; // 1 MiB
/** Maximum fence delimiter length; fences longer than this are treated as plain text. */
const MAX_FENCE_LEN = 20;
/** CommonMark-aligned cap on nested parentheses inside bare Markdown link destinations. */
const MAX_PAREN_DEPTH = 32;
/** Maximum recursive link-label sanitization depth. */
const MAX_LINK_DEPTH = 4;
/** CommonMark §4.7 link-label length cap (999 chars, with slight whitespace margin). */
const MAX_REF_LABEL_CHARS = 1024;

const UNSAFE_SCHEMES = new Set<string>(["javascript", "vbscript", "data", "file", "blob"]);

const NAMED_SCHEME_ENTITIES: Readonly<Record<string, number>> = {
  colon: 0x3a, // :
  tab: 0x09,
  newline: 0x0a,
  nbsp: 0x20,
  amp: 0x26, // &
  sol: 0x2f, // /
  bsol: 0x5c, // \
  lt: 0x3c,
  gt: 0x3e,
  quot: 0x22,
  apos: 0x27,
  num: 0x23, // #
  quest: 0x3f, // ?
  period: 0x2e, // .
  plus: 0x2b, // +
  hyphen: 0x2d, // -
};

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiControlOrSpace(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

function isHorizontalSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 0x3a || // :
    code === 0x2d // -
  );
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 0x2b || // +
    code === 0x2d || // -
    code === 0x2e // .
  );
}

/**
 * Single-pass O(n) zero-regex decoder extracting a normalized URL scheme from a
 * Markdown destination after CommonMark backslash-unescaping, numeric HTML
 * character references (`&#58;`, `&#x73;`, including leading zeros), named
 * character references (`&colon;`, `&Tab;`, `&NewLine;`, etc.), and stripping
 * ASCII control/whitespace characters (`<= 0x20`, `0x7f`) that URL parsers
 * ignore inside schemes.
 *
 * Returns the lowercased scheme before `:` (e.g. `"javascript"`, `"https"`),
 * or `null` if the destination has no scheme (relative path / fragment / query).
 */
function extractDecodedScheme(rawUrl: string): { scheme: string; restStart: number } | null {
  let scheme = "";
  let i = 0;

  while (i < rawUrl.length) {
    let code = rawUrl.charCodeAt(i);
    let nextIdx = i + 1;

    // 1. CommonMark §6.3 backslash escape of ASCII punctuation inside destinations
    if (code === 0x5c /* \ */ && i + 1 < rawUrl.length) {
      const escaped = rawUrl.charCodeAt(i + 1);
      if (isAsciiPunctuation(escaped)) {
        code = escaped;
        nextIdx = i + 2;
      }
    } else if (code === 0x26 /* & */ && i + 2 < rawUrl.length) {
      // 2. HTML character reference: numeric (&#58; / &#x3a;) or named (&colon;)
      const second = rawUrl.charCodeAt(i + 1);
      if (second === 0x23 /* # */) {
        const third = rawUrl.charCodeAt(i + 2);
        const isHex = third === 0x78 /* x */ || third === 0x58 /* X */;
        let p = isHex ? i + 3 : i + 2;
        const digitStart = p;
        let cp = 0;
        let digitCount = 0;
        while (p < rawUrl.length && digitCount < 16) {
          const dc = rawUrl.charCodeAt(p);
          if (isHex) {
            if (!isHexDigit(dc)) break;
            const val =
              dc <= 0x39 ? dc - 0x30 : dc <= 0x46 ? dc - 0x41 + 10 : dc - 0x61 + 10;
            cp = cp <= 0x10ffff ? cp * 16 + val : 0x110000;
          } else {
            if (!isAsciiDigit(dc)) break;
            cp = cp <= 0x10ffff ? cp * 10 + (dc - 0x30) : 0x110000;
          }
          p += 1;
          digitCount += 1;
        }
        // Skip any remaining excess digits beyond 16 so malformed huge entities stay O(n)
        while (p < rawUrl.length && (isHex ? isHexDigit(rawUrl.charCodeAt(p)) : isAsciiDigit(rawUrl.charCodeAt(p)))) {
          p += 1;
        }
        if (p > digitStart && p < rawUrl.length && rawUrl.charCodeAt(p) === 0x3b /* ; */) {
          code = cp <= 0x10ffff ? cp : 0xfffd;
          nextIdx = p + 1;
        }
      } else if (isAsciiLetter(second)) {
        let p = i + 2;
        while (
          p < rawUrl.length &&
          p - (i + 1) <= 32 &&
          (isAsciiLetter(rawUrl.charCodeAt(p)) || isAsciiDigit(rawUrl.charCodeAt(p)))
        ) {
          p += 1;
        }
        if (p < rawUrl.length && rawUrl.charCodeAt(p) === 0x3b /* ; */) {
          const name = rawUrl.slice(i + 1, p).toLowerCase();
          const mapped = NAMED_SCHEME_ENTITIES[name];
          if (mapped !== undefined) {
            code = mapped;
            nextIdx = p + 1;
          }
        }
      }
    }

    i = nextIdx;

    // Ignore ASCII control characters and whitespace anywhere in/before the scheme
    if (isAsciiControlOrSpace(code)) {
      continue;
    }

    if (code === 0x3a /* : */) {
      return scheme.length > 0 ? { scheme, restStart: i } : null;
    }

    // Relative path / query / fragment encountered before `:` -> no URL scheme
    if (code === 0x2f /* / */ || code === 0x3f /* ? */ || code === 0x23 /* # */) {
      return null;
    }

    if (scheme.length === 0) {
      if (!isAsciiLetter(code)) return null;
    } else if (!isSchemeChar(code)) {
      return null;
    }

    scheme += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 32 : code);
    if (scheme.length > 32) {
      return null;
    }
  }

  return null;
}

function hasUnsafeScheme(rawUrl: string): boolean {
  const parsed = extractDecodedScheme(rawUrl);
  if (!parsed) return false;
  return UNSAFE_SCHEMES.has(parsed.scheme);
}

function hasHttpScheme(rawUrl: string): boolean {
  const parsed = extractDecodedScheme(rawUrl);
  if (!parsed || (parsed.scheme !== "http" && parsed.scheme !== "https")) return false;
  const trimmed = rawUrl.trimStart().toLowerCase();
  return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

function normalizeRefLabel(raw: string): string {
  // CommonMark §4.7: strip leading/trailing whitespace, collapse internal whitespace, case-fold.
  let out = "";
  let inSpace = false;
  const trimmed = raw.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (isAsciiSpace(code)) {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
    } else {
      out += trimmed[i];
      inSpace = false;
    }
  }
  return out.toLowerCase();
}

function escapeAngleBrackets(segment: string): string {
  const parts: string[] = [];
  let last = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment.charCodeAt(i);
    if (ch === 0x3c /* < */) {
      if (i > last) parts.push(segment.slice(last, i));
      parts.push("&lt;");
      last = i + 1;
    } else if (ch === 0x3e /* > */) {
      if (i > last) parts.push(segment.slice(last, i));
      parts.push("&gt;");
      last = i + 1;
    }
  }
  if (last === 0) return segment;
  if (last < segment.length) parts.push(segment.slice(last));
  return parts.join("");
}

/**
 * Single-pass strictly O(n) inline backtick code-span finder.
 * Collects all unescaped backtick runs grouped by exact run length and matches
 * openers to closers via monotonic per-length cursors (never rescans).
 */
function findInlineCodeSpans(text: string): Map<number, number> {
  const spans = new Map<number, number>();
  if (!text.includes("`")) return spans;

  const runs: Array<{ start: number; len: number; escaped: boolean }> = [];
  const positionsByLen = new Map<number, number[]>();

  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x60 /* ` */) {
      // Count preceding backslashes to know whether this opening run is escaped.
      // Per CommonMark §6.1, backslashes do NOT escape closing backticks inside a code span,
      // so every run is recorded as a potential closer, while `escaped` prevents opening.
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
    while (cur < list.length && list[cur] <= idx) {
      cur += 1;
    }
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

/**
 * Single-pass strictly O(n) bracket matcher mapping every balanced `[` or `![`
 * opener index to its matching `]` index, skipping inline code spans and
 * backslash-escaped characters (`\[`, `\]`, `\!`, `\\`).
 */
function computeBracketPairs(
  text: string,
  codeSpanEndAt: Map<number, number>,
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
        const openIdx = stack.pop()!;
        pairs.set(openIdx, i);
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return pairs;
}

interface ParsedDestination {
  url: string;
  endIdx: number;
}

interface DestScanCache {
  lastCloseParen: number;
  noDoubleQuoteFrom: number;
  noSingleQuoteFrom: number;
}

function createDestScanCache(text: string): DestScanCache {
  return {
    lastCloseParen: text.lastIndexOf(")"),
    noDoubleQuoteFrom: text.lastIndexOf('"') === -1 ? 0 : text.length,
    noSingleQuoteFrom: text.lastIndexOf("'") === -1 ? 0 : text.length,
  };
}

/**
 * Parse a Markdown inline link/image destination starting at `(`:
 *   ( <url> | bareUrl [ "title" | 'title' | (title) ] )
 * Handles backslash-escaped parens/quotes, angle-bracket URLs without `<`/`\n`,
 * and bounded paren nesting (`MAX_PAREN_DEPTH = 32`) in strictly linear time.
 */
function parseLinkDestination(
  text: string,
  openParenIdx: number,
  cache: DestScanCache,
): ParsedDestination | null {
  if (openParenIdx >= cache.lastCloseParen || text.charCodeAt(openParenIdx) !== 0x28 /* ( */) {
    return null;
  }

  let p = openParenIdx + 1;
  while (p < text.length && isAsciiSpace(text.charCodeAt(p))) {
    p += 1;
  }
  if (p >= text.length) return null;

  let url = "";
  if (text.charCodeAt(p) === 0x3c /* < */) {
    // CommonMark §6.3: angle-bracketed destination cannot contain unescaped `<`, `>`, or newline.
    const urlStart = p + 1;
    let q = urlStart;
    while (q < text.length) {
      const c = text.charCodeAt(q);
      if (c === 0x5c /* \ */ && q + 1 < text.length) {
        q += 2;
        continue;
      }
      if (c === 0x3e /* > */) break;
      if (c === 0x3c /* < */ || c === 0x0a || c === 0x0d) {
        return null;
      }
      q += 1;
    }
    if (q >= text.length || text.charCodeAt(q) !== 0x3e /* > */ || q > cache.lastCloseParen) {
      return null;
    }
    url = text.slice(urlStart, q).trim();
    p = q + 1;
  } else {
    const urlStart = p;
    let depth = 0;
    while (p < text.length) {
      const code = text.charCodeAt(p);
      if (code === 0x5c /* \ */ && p + 1 < text.length) {
        p += 2;
        continue;
      }
      if (isAsciiSpace(code)) break;
      if (code === 0x28 /* ( */) {
        depth += 1;
        if (depth > MAX_PAREN_DEPTH) return null;
      } else if (code === 0x29 /* ) */) {
        if (depth === 0) break;
        depth -= 1;
      }
      p += 1;
    }
    if (depth !== 0) return null;
    url = text.slice(urlStart, p).trim();
  }

  // Optional whitespace + optional title ("...", '...', or (...)) + closing ')'
  const beforeSpace = p;
  while (p < text.length && isAsciiSpace(text.charCodeAt(p))) {
    p += 1;
  }

  if (p < text.length && p > beforeSpace) {
    const delim = text.charCodeAt(p);
    if (delim === 0x22 /* " */ || delim === 0x27 /* ' */) {
      const noFrom = delim === 0x22 ? cache.noDoubleQuoteFrom : cache.noSingleQuoteFrom;
      if (p >= noFrom) return null;
      let q = p + 1;
      let prevNl = false;
      while (q < text.length) {
        const c = text.charCodeAt(q);
        if (c === 0x5c /* \ */ && q + 1 < text.length) {
          prevNl = false;
          q += 2;
          continue;
        }
        if (c === delim) break;
        if (c === 0x0a) {
          if (prevNl) return null; // blank line terminates link title
          prevNl = true;
        } else if (!isHorizontalSpace(c)) {
          prevNl = false;
        }
        q += 1;
      }
      if (q >= text.length || text.charCodeAt(q) !== delim) {
        if (delim === 0x22) cache.noDoubleQuoteFrom = Math.min(cache.noDoubleQuoteFrom, p);
        else cache.noSingleQuoteFrom = Math.min(cache.noSingleQuoteFrom, p);
        return null;
      }
      if (q > cache.lastCloseParen) return null;
      p = q + 1;
      while (p < text.length && isAsciiSpace(text.charCodeAt(p))) {
        p += 1;
      }
    } else if (delim === 0x28 /* ( */) {
      // CommonMark parenthesized title `(title)` cannot contain unescaped `(` or blank line.
      let q = p + 1;
      let prevNl = false;
      while (q < text.length) {
        const c = text.charCodeAt(q);
        if (c === 0x5c /* \ */ && q + 1 < text.length) {
          prevNl = false;
          q += 2;
          continue;
        }
        if (c === 0x28 /* ( */) return null;
        if (c === 0x29 /* ) */) break;
        if (c === 0x0a) {
          if (prevNl) return null;
          prevNl = true;
        } else if (!isHorizontalSpace(c)) {
          prevNl = false;
        }
        q += 1;
      }
      if (q >= text.length || text.charCodeAt(q) !== 0x29 || q > cache.lastCloseParen) {
        return null;
      }
      p = q + 1;
      while (p < text.length && isAsciiSpace(text.charCodeAt(p))) {
        p += 1;
      }
    }
  }

  if (p >= text.length || text.charCodeAt(p) !== 0x29 /* ) */) {
    return null;
  }

  return { url, endIdx: p + 1 };
}

/**
 * Normalize image alt text into safe plain label text that cannot re-open
 * Markdown images, nested brackets, or raw HTML inside `[图片: ...]`.
 */
function sanitizeAltLabel(rawAlt: string): string {
  const parts: string[] = [];
  let i = 0;
  let lastWasSpace = false;
  while (i < rawAlt.length) {
    const code = rawAlt.charCodeAt(i);
    if (code === 0x5c /* \ */ && i + 1 < rawAlt.length) {
      const next = rawAlt.charCodeAt(i + 1);
      if (next === 0x5b || next === 0x5d || next === 0x21) {
        parts.push(rawAlt[i + 1]);
        lastWasSpace = false;
        i += 2;
        continue;
      }
    }
    if (code === 0x0a || code === 0x0d) {
      if (!lastWasSpace && parts.length > 0) {
        parts.push(" ");
        lastWasSpace = true;
      }
      i += 1;
      continue;
    }
    if (code === 0x21 /* ! */ && i + 1 < rawAlt.length && rawAlt.charCodeAt(i + 1) === 0x5b /* [ */) {
      // Strip nested image opener inside alt text
      i += 2;
      continue;
    }
    if (code === 0x5b /* [ */ || code === 0x5d /* ] */) {
      // Replace raw brackets inside rewritten link label so they cannot break `[图片: ...](url)`
      parts.push(code === 0x5b ? "(" : ")");
      lastWasSpace = false;
      i += 1;
      continue;
    }
    if (code === 0x3c /* < */) {
      parts.push("&lt;");
      lastWasSpace = false;
      i += 1;
      continue;
    }
    if (code === 0x3e /* > */) {
      parts.push("&gt;");
      lastWasSpace = false;
      i += 1;
      continue;
    }
    parts.push(rawAlt[i]);
    lastWasSpace = isHorizontalSpace(code);
    i += 1;
  }
  return parts.join("").trim() || "图片";
}

/**
 * Single-pass strictly O(n) raw HTML & comment escaper with monotonic caches.
 * Preserves standard Markdown HTTP(S) autolinks like `<https://example.com>`.
 */
function escapeRawHtmlSegment(text: string): string {
  const firstLt = text.indexOf("<");
  if (firstLt === -1) return text;

  const parts: string[] = [];
  let i = 0;
  let cachedCommentEnd = -2;
  let cachedGt = -2;
  let cachedLt = -2;

  const findNextCommentEnd = (from: number): number => {
    if (cachedCommentEnd === -1) return -1;
    if (cachedCommentEnd < from) {
      cachedCommentEnd = text.indexOf("-->", from);
    }
    return cachedCommentEnd;
  };

  const findNextGt = (from: number): number => {
    if (cachedGt === -1) return -1;
    if (cachedGt < from) {
      cachedGt = text.indexOf(">", from);
    }
    return cachedGt;
  };

  const findNextLt = (from: number): number => {
    if (cachedLt === -1) return -1;
    if (cachedLt < from) {
      cachedLt = text.indexOf("<", from);
    }
    return cachedLt;
  };

  while (i < text.length) {
    const lt = findNextLt(i);
    if (lt === -1) {
      parts.push(text.slice(i));
      break;
    }

    if (lt > i) {
      parts.push(text.slice(i, lt));
    }

    // 1. HTML comment: <!-- ... --> (or unclosed <!-- escaped safely in O(1) after cache miss)
    if (text.startsWith("<!--", lt)) {
      const endComment = findNextCommentEnd(lt + 4);
      if (endComment !== -1) {
        parts.push(escapeAngleBrackets(text.slice(lt, endComment + 3)));
        i = endComment + 3;
        continue;
      }
      parts.push("&lt;!--");
      i = lt + 4;
      continue;
    }

    // 2. Preserve standard Markdown HTTP(S) autolinks: <http://...> or <https://...>;
    //    neutralize non-HTTP(S) URI autolinks (e.g. <javascript:alert(1)>, <file:///...>).
    const restLower = text.slice(lt + 1, lt + 9).toLowerCase();
    if (restLower.startsWith("http://") || restLower.startsWith("https://")) {
      const gt = findNextGt(lt + 8);
      if (gt !== -1) {
        const innerLt = findNextLt(lt + 1);
        let validAutolink = innerLt === -1 || innerLt > gt;
        if (validAutolink) {
          for (let k = lt + 1; k < gt; k += 1) {
            if (isAsciiSpace(text.charCodeAt(k))) {
              validAutolink = false;
              break;
            }
          }
        }
        if (validAutolink) {
          parts.push(text.slice(lt, gt + 1));
          i = gt + 1;
          continue;
        }
      }
    } else if (lt + 2 < text.length && isAsciiLetter(text.charCodeAt(lt + 1))) {
      const gt = findNextGt(lt + 2);
      if (gt !== -1) {
        const innerLt = findNextLt(lt + 1);
        if (innerLt === -1 || innerLt > gt) {
          // Check CommonMark §6.5 URI autolink: <scheme:non-space-chars>
          let s = lt + 1;
          while (s < gt && s - (lt + 1) < 32 && isSchemeChar(text.charCodeAt(s))) {
            s += 1;
          }
          if (s > lt + 2 && s < gt && text.charCodeAt(s) === 0x3a /* : */) {
            let hasSpace = false;
            for (let k = s + 1; k < gt; k += 1) {
              if (isAsciiSpace(text.charCodeAt(k))) {
                hasSpace = true;
                break;
              }
            }
            if (!hasSpace) {
              parts.push(escapeAngleBrackets(text.slice(lt, gt + 1)));
              i = gt + 1;
              continue;
            }
          }
        }
      }
    }

    // 3. Raw HTML opening/closing/self-closing tag: </?tagName( ...)?/?>
    let p = lt + 1;
    if (p < text.length && text.charCodeAt(p) === 0x2f /* / */) {
      p += 1;
    }
    if (p >= text.length || !isAsciiLetter(text.charCodeAt(p))) {
      parts.push("<");
      i = lt + 1;
      continue;
    }
    p += 1;
    while (p < text.length && isTagNameChar(text.charCodeAt(p))) {
      p += 1;
    }

    if (p >= text.length) {
      parts.push("<");
      i = lt + 1;
      continue;
    }

    const nextCode = text.charCodeAt(p);
    if (nextCode === 0x3e /* > */) {
      parts.push(escapeAngleBrackets(text.slice(lt, p + 1)));
      i = p + 1;
      continue;
    }
    if (nextCode === 0x2f /* / */ && p + 1 < text.length && text.charCodeAt(p + 1) === 0x3e /* > */) {
      parts.push(escapeAngleBrackets(text.slice(lt, p + 2)));
      i = p + 2;
      continue;
    }
    if (isAsciiSpace(nextCode)) {
      const gt = findNextGt(p + 1);
      if (gt === -1) {
        parts.push(text.slice(lt));
        break;
      }
      const innerLt = findNextLt(p + 1);
      if (innerLt === -1 || innerLt > gt) {
        parts.push(escapeAngleBrackets(text.slice(lt, gt + 1)));
        i = gt + 1;
        continue;
      }
    }

    parts.push("<");
    i = lt + 1;
  }

  return parts.join("");
}

function escapeRawHtmlOutsideCode(block: string): string {
  if (!block.includes("<")) return block;
  const codeSpanEndAt = findInlineCodeSpans(block);
  if (codeSpanEndAt.size === 0) {
    return escapeRawHtmlSegment(block);
  }
  const parts: string[] = [];
  let i = 0;
  let plainStart = 0;
  while (i < block.length) {
    const codeEnd = codeSpanEndAt.get(i);
    if (codeEnd !== undefined) {
      if (i > plainStart) {
        parts.push(escapeRawHtmlSegment(block.slice(plainStart, i)));
      }
      parts.push(block.slice(i, codeEnd));
      i = codeEnd;
      plainStart = i;
      continue;
    }
    i += 1;
  }
  if (plainStart < block.length) {
    parts.push(escapeRawHtmlSegment(block.slice(plainStart)));
  }
  return parts.join("");
}

/**
 * Single-pass O(n) sanitizer for Markdown images and unsafe links over a
 * non-fenced text block. Respects inline code spans (including code spans inside
 * image alt text) and balanced/escaped brackets.
 */
function sanitizeBlockImagesAndLinks(
  block: string,
  refDefs: ReadonlyMap<string, string>,
  insideLink = false,
  depth = 0,
): string {
  if (!block.includes("[") && !block.includes("![")) {
    return block;
  }

  const codeSpanEndAt = findInlineCodeSpans(block);
  const matchingClose = computeBracketPairs(block, codeSpanEndAt);
  const destCache = createDestScanCache(block);

  const parts: string[] = [];
  let i = 0;
  let chunkStart = 0;

  const flushPlain = (end: number) => {
    if (end > chunkStart) {
      parts.push(block.slice(chunkStart, end));
    }
  };

  while (i < block.length) {
    const codeEnd = codeSpanEndAt.get(i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }

    const code = block.charCodeAt(i);
    if (code === 0x5c /* \ */ && i + 1 < block.length) {
      i += 2;
      continue;
    }

    // 1. Unescaped Markdown image opener `![`
    if (code === 0x21 /* ! */ && i + 1 < block.length && block.charCodeAt(i + 1) === 0x5b /* [ */) {
      flushPlain(i);
      const closeBracket = matchingClose.get(i);
      if (closeBracket !== undefined) {
        const afterClose = closeBracket + 1;

        // 1a. Inline image: ![alt](dest "opt title")
        if (afterClose < block.length && block.charCodeAt(afterClose) === 0x28 /* ( */) {
          const parsed = parseLinkDestination(block, afterClose, destCache);
          if (parsed) {
            const safeAlt = sanitizeAltLabel(block.slice(i + 2, closeBracket));
            if (!insideLink && hasHttpScheme(parsed.url)) {
              parts.push(`[图片: ${safeAlt}](${parsed.url})`);
            } else if (insideLink) {
              parts.push(`图片: ${safeAlt}`);
            } else {
              parts.push(`[图片: ${safeAlt}]`);
            }
            i = parsed.endIdx;
            chunkStart = i;
            continue;
          }
        }

        // 1b. Full or collapsed reference image: ![alt][ref] or ![alt][]
        if (afterClose < block.length && block.charCodeAt(afterClose) === 0x5b /* [ */) {
          const refClose = matchingClose.get(afterClose);
          if (refClose !== undefined) {
            const safeAlt = sanitizeAltLabel(block.slice(i + 2, closeBracket));
            parts.push(insideLink ? `图片: ${safeAlt}` : `[图片: ${safeAlt}]`);
            i = refClose + 1;
            chunkStart = i;
            continue;
          }
        }

        // 1c. Shortcut reference image: ![alt] paired with a reference definition [alt]: url
        if (refDefs.size > 0 && closeBracket - (i + 2) <= MAX_REF_LABEL_CHARS) {
          const rawAlt = block.slice(i + 2, closeBracket);
          if (refDefs.has(normalizeRefLabel(rawAlt))) {
            const safeAlt = sanitizeAltLabel(rawAlt);
            parts.push(insideLink ? `图片: ${safeAlt}` : `[图片: ${safeAlt}]`);
            i = afterClose;
            chunkStart = i;
            continue;
          }
        }
      }

      // 1d. Fail-safe guarantee: never leave an unescaped `![` outside code blocks/spans,
      //     so no CommonMark/GFM renderer can ever turn it into an image fetch.
      parts.push("\\![");
      i += 2;
      chunkStart = i;
      continue;
    }

    // 2. Unescaped Markdown inline link `[label](dest)`
    if (code === 0x5b /* [ */) {
      const closeBracket = matchingClose.get(i);
      if (
        closeBracket !== undefined &&
        closeBracket > i + 1 &&
        closeBracket + 1 < block.length &&
        block.charCodeAt(closeBracket + 1) === 0x28 /* ( */
      ) {
        const parsed = parseLinkDestination(block, closeBracket + 1, destCache);
        if (parsed) {
          const rawLabel = block.slice(i + 1, closeBracket);
          const sanitizedLabel =
            depth < MAX_LINK_DEPTH && (rawLabel.includes("![") || rawLabel.includes("["))
              ? sanitizeBlockImagesAndLinks(rawLabel, refDefs, true, depth + 1)
              : rawLabel;

          flushPlain(i);
          if (hasUnsafeScheme(parsed.url)) {
            parts.push(sanitizedLabel);
          } else if (sanitizedLabel !== rawLabel) {
            parts.push(`[${sanitizedLabel}]${block.slice(closeBracket + 1, parsed.endIdx)}`);
          } else {
            parts.push(block.slice(i, parsed.endIdx));
          }
          i = parsed.endIdx;
          chunkStart = i;
          continue;
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(block.length);
  return parts.join("");
}

/**
 * Parse a CommonMark §4.7 reference link definition on line `lines[idx]`
 * (including a destination placed on the next line) and neutralize unsafe
 * schemes (`javascript:`, `data:`, `file:`, `vbscript:`) to `about:blank`.
 */
function parseAndSanitizeRefLinkDef(
  lines: string[],
  idx: number,
  refDefs: Map<string, string>,
): void {
  const line = lines[idx];
  let p = 0;
  while (p < line.length && p < 3 && isHorizontalSpace(line.charCodeAt(p))) {
    p += 1;
  }
  if (p >= line.length || line.charCodeAt(p) !== 0x5b /* [ */) return;

  // Scan label allowing escaped `\]`
  let q = p + 1;
  while (q < line.length) {
    const c = line.charCodeAt(q);
    if (c === 0x5c /* \ */ && q + 1 < line.length) {
      q += 2;
      continue;
    }
    if (c === 0x5b /* [ */) return; // unescaped '[' invalid in ref label
    if (c === 0x5d /* ] */) break;
    q += 1;
  }
  if (q <= p + 1 || q - (p + 1) > MAX_REF_LABEL_CHARS || q + 1 >= line.length || line.charCodeAt(q + 1) !== 0x3a /* : */) {
    return;
  }

  const label = normalizeRefLabel(line.slice(p + 1, q));
  if (!label) return;

  let targetIdx = idx;
  let urlStart = q + 2;
  while (urlStart < line.length && isHorizontalSpace(line.charCodeAt(urlStart))) {
    urlStart += 1;
  }

  // CommonMark allows destination on the very next non-empty line: `[ref]:\n  https://...`
  if (urlStart >= line.length) {
    if (idx + 1 >= lines.length) return;
    targetIdx = idx + 1;
    const nextLine = lines[targetIdx];
    urlStart = 0;
    while (urlStart < nextLine.length && isHorizontalSpace(nextLine.charCodeAt(urlStart))) {
      urlStart += 1;
    }
    if (urlStart >= nextLine.length) return;
  }

  const targetLine = lines[targetIdx];
  let urlEnd = urlStart;
  let url = "";
  if (targetLine.charCodeAt(urlStart) === 0x3c /* < */) {
    let r = urlStart + 1;
    while (r < targetLine.length) {
      const c = targetLine.charCodeAt(r);
      if (c === 0x5c && r + 1 < targetLine.length) {
        r += 2;
        continue;
      }
      if (c === 0x3e /* > */) break;
      if (c === 0x3c /* < */) return;
      r += 1;
    }
    if (r >= targetLine.length || targetLine.charCodeAt(r) !== 0x3e) return;
    url = targetLine.slice(urlStart + 1, r).trim();
    urlEnd = r + 1;
  } else {
    while (urlEnd < targetLine.length && !isAsciiSpace(targetLine.charCodeAt(urlEnd))) {
      urlEnd += 1;
    }
    url = targetLine.slice(urlStart, urlEnd).trim();
  }

  if (!url) return;

  if (hasUnsafeScheme(url)) {
    lines[targetIdx] = targetLine.slice(0, urlStart) + "about:blank" + targetLine.slice(urlEnd);
    if (!refDefs.has(label)) refDefs.set(label, "about:blank");
  } else if (!refDefs.has(label)) {
    refDefs.set(label, url);
  }
}

function parseOpeningFence(line: string): { ch: "`" | "~"; len: number } | null {
  let p = 0;
  while (p < line.length && p < 3 && (line.charCodeAt(p) === 0x20 || line.charCodeAt(p) === 0x09)) {
    p += 1;
  }
  if (p >= line.length) return null;
  const ch = line[p];
  if (ch !== "`" && ch !== "~") return null;

  let len = 1;
  while (p + len < line.length && line[p + len] === ch) {
    len += 1;
  }
  if (len < 3 || len > MAX_FENCE_LEN) return null;

  // Backtick info strings cannot contain backticks per CommonMark
  if (ch === "`" && line.indexOf("`", p + len) !== -1) {
    return null;
  }
  return { ch, len };
}

function isClosingFence(line: string, ch: "`" | "~", minLen: number): boolean {
  let p = 0;
  while (p < line.length && p < 3 && (line.charCodeAt(p) === 0x20 || line.charCodeAt(p) === 0x09)) {
    p += 1;
  }
  let len = 0;
  while (p + len < line.length && line[p + len] === ch) {
    len += 1;
  }
  if (len < minLen) return false;
  for (let k = p + len; k < line.length; k += 1) {
    const code = line.charCodeAt(k);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0d) {
      return false;
    }
  }
  return true;
}

/**
 * Sanitize Markdown for safe rendering inside Paseo's `<Markdown>` component.
 * Preserves headings, emphasis, safe links, lists, GFM tables, blockquotes,
 * fenced code blocks, and inline code spans while neutralizing all CommonMark/
 * GFM image forms, raw HTML, and unsafe link schemes in strictly linear O(n) time.
 */
export function sanitizeMarkdownForPreview(input: string): string {
  if (!input) return "";

  // Reject documents larger than 1 MiB to prevent memory/render stalls from
  // degenerate or malicious input.
  if (input.length > SANITIZE_MAX_CHARS) {
    return (
      "> ⚠️ 模型输出过长（" +
      Math.round(input.length / 1024) +
      " KiB），无法渲染。\n\n可切换到 **源码（Raw）** 模式查看原文。"
    );
  }

  const normalized = input.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");

  // 1. Partition lines into fenced code segments (preserved verbatim) vs
  //    non-fenced text blocks, and collect/sanitize all reference definitions.
  type Segment = { kind: "fence"; lines: string[] } | { kind: "text"; startIdx: number; endIdx: number };
  const segments: Segment[] = [];
  const refDefs = new Map<string, string>();

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let currentFenceLines: string[] = [];
  let textStartIdx: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFenceChar === null) {
      const opening = parseOpeningFence(line);
      if (opening) {
        if (textStartIdx !== null) {
          segments.push({ kind: "text", startIdx: textStartIdx, endIdx: i });
          textStartIdx = null;
        }
        activeFenceChar = opening.ch;
        activeFenceLen = opening.len;
        currentFenceLines = [line];
      } else {
        if (textStartIdx === null) textStartIdx = i;
      }
    } else {
      currentFenceLines.push(line);
      if (isClosingFence(line, activeFenceChar, activeFenceLen)) {
        segments.push({ kind: "fence", lines: currentFenceLines });
        currentFenceLines = [];
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }
  }
  if (activeFenceChar !== null) {
    segments.push({ kind: "fence", lines: currentFenceLines });
  } else if (textStartIdx !== null) {
    segments.push({ kind: "text", startIdx: textStartIdx, endIdx: lines.length });
  }

  // Pass 1B: Collect reference definitions across all non-fenced lines
  // (neutralizing unsafe ref schemes in place before block sanitization).
  for (const seg of segments) {
    if (seg.kind !== "text") continue;
    for (let i = seg.startIdx; i < seg.endIdx; i += 1) {
      parseAndSanitizeRefLinkDef(lines, i, refDefs);
    }
  }

  // Pass 2: Sanitize each non-fenced block in strictly linear O(n) time;
  //         emit fenced code blocks verbatim.
  const outBlocks: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "fence") {
      outBlocks.push(seg.lines.join("\n"));
    } else {
      const rawBlock = lines.slice(seg.startIdx, seg.endIdx).join("\n");
      const afterImagesAndLinks = sanitizeBlockImagesAndLinks(rawBlock, refDefs);
      const afterHtml = escapeRawHtmlOutsideCode(afterImagesAndLinks);
      outBlocks.push(afterHtml);
    }
  }

  return outBlocks.join("\n");
}
