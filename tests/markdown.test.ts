import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { Turn } from "../shared/contracts";
import {
  DEFAULT_BOUNDED_MAP_MAX,
  countGraphemes,
  formatRelativeTimeZh,
  formatSessionUsageLine,
  formatTurnUsageLine,
  getTurnDisplayParts,
  getTurnReasoningText,
  getTurnReplyText,
  hasMoreGraphemesThan,
  hashPendingMessageText,
  normalizePathForMatch,
  setBoundedMapEntry,
  sliceCodePoints,
  sliceGraphemes,
  toolStatusDisplay,
  truncateCodePoints,
  truncateGraphemes,
} from "../shared/formatters";
import { resolveBottomSafeAreaPadding } from "../client/keyboard-layout";
import { sanitizeMarkdownForPreview } from "../shared/markdown";

test("sanitizeMarkdownForPreview preserves genuine GFM headings, emphasis, links, lists, fenced code, and tables", () => {
  const input = [
    "# 标题一",
    "## 标题二",
    "",
    "正文包含 **粗体**、*斜体*、~~删除线~~ 与 [Paseo 文档](https://paseo.sh/docs)。",
    "",
    "- 无序项 A",
    "- 无序项 B",
    "1. 有序项 1",
    "2. 有序项 2",
    "",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| 插件 | 已完成 |",
    "",
    "```ts",
    "const tag = '<img src=\"https://example.com/x.png\" />';",
    "const md = '![diagram](https://example.com/a.png)';",
    "```",
  ].join("\n");

  const out = sanitizeMarkdownForPreview(input);
  assert.equal(out, input);
});

test("sanitizeMarkdownForPreview blocks remote images, data images, and reference images without touching code", () => {
  const input = [
    "跟踪像素：![pixel](https://evil.example/t.png \"track\")",
    "内嵌图片：![shot](data:image/png;base64,AAAA)",
    "引用图片：![arch][img1]",
    "行内代码保留：`![keep](https://example.com/in-code.png)`",
  ].join("\n");

  const out = sanitizeMarkdownForPreview(input);
  assert.match(out, /跟踪像素：\[图片: pixel\]\(https:\/\/evil\.example\/t\.png\)/);
  assert.doesNotMatch(out, /!\[pixel\]/);
  assert.match(out, /内嵌图片：\[图片: shot\]/);
  assert.doesNotMatch(out, /data:image/);
  assert.match(out, /引用图片：\[图片: arch\]/);
  assert.match(out, /`!\[keep\]\(https:\/\/example\.com\/in-code\.png\)`/);
});

test("sanitizeMarkdownForPreview escapes raw HTML tags and neutralizes unsafe link schemes", () => {
  const input = [
    '<script>alert("xss")</script>',
    '<img src="https://evil.example/p.gif" onerror="x()" />',
    "<!-- secret comment -->",
    "危险链接：[点我](javascript:alert(1)) 与 [本地](file:///c:/windows/win.ini)",
    "安全自动链接：<https://paseo.sh>",
  ].join("\n");

  const out = sanitizeMarkdownForPreview(input);
  assert.match(out, /&lt;script&gt;alert\("xss"\)&lt;\/script&gt;/);
  assert.match(out, /&lt;img src="https:\/\/evil\.example\/p\.gif" onerror="x\(\)" \/&gt;/);
  assert.match(out, /&lt;!-- secret comment --&gt;/);
  assert.match(out, /危险链接：点我 与 本地/);
  assert.doesNotMatch(out, /javascript:/i);
  assert.match(out, /<https:\/\/paseo\.sh>/);
});

test("sanitizeMarkdownForPreview keeps tilde fenced code blocks untouched", () => {
  const input = [
    "~~~html",
    "<iframe src=\"https://evil.example\"></iframe>",
    "~~~",
    "<iframe src=\"https://evil.example\"></iframe>",
  ].join("\n");

  const out = sanitizeMarkdownForPreview(input);
  const lines = out.split("\n");
  assert.equal(lines[1], '<iframe src="https://evil.example"></iframe>');
  assert.equal(lines[3], '&lt;iframe src="https://evil.example"&gt;&lt;/iframe&gt;');
});

test("sanitizeMarkdownForPreview handles extreme input without crashing", () => {
  // Over-size document: should return a graceful error message, not crash
  const big = "x".repeat(2_000_000);
  const out = sanitizeMarkdownForPreview(big);
  assert.match(out, /模型输出过长/);
  assert.match(out, /Raw/);

  // Fence with extreme backtick count: should be treated as plain text (not a
  // code fence) because the backtick count exceeds MAX_FENCE_LEN, preventing
  // `new RegExp` from generating a regex for a 300-char fence delimiter.
  const extremeFence = "```".repeat(100) + "\nplain content\n" + "```".repeat(100);
  const out2 = sanitizeMarkdownForPreview(extremeFence);
  // Content is preserved because extreme fences are treated as plain text
  assert.match(out2, /plain content/);

  // Degenerate: many unclosed HTML comment markers shouldn't stack overflow
  const manyMarkers = "<!-- open -->".repeat(5000) + " normal text";
  const out3 = sanitizeMarkdownForPreview(manyMarkers);
  // Should complete without crashing — the HTML comments are escaped
  assert.match(out3, /normal text/);
  assert.match(out, /源码/);
});

test("sanitizeMarkdownForPreview stays O(n) and stack-safe on Hermes regex-crash triggers", () => {
  const t0 = Date.now();

  // 1. Nested-quantifier URL payloads that used to crash Hermes regex stack depth
  const manyUnclosedLinks = "[label](".repeat(5000) + "end";
  const r1 = sanitizeMarkdownForPreview(manyUnclosedLinks);
  assert.ok(r1.endsWith("end"));

  const deepParens = "[doc](https://example.com/" + "(a)".repeat(4000) + ")";
  const r2 = sanitizeMarkdownForPreview(deepParens);
  assert.match(r2, /https:\/\/example\.com\//);

  const deepNestedOpenParens = "[doc](https://example.com/" + "(".repeat(200) + "a" + ")".repeat(200) + ")";
  const r2b = sanitizeMarkdownForPreview(deepNestedOpenParens);
  assert.ok(r2b.includes("https://example.com/"));

  // 2. Unclosed HTML tags followed by a single '>' (classic lazy-regex / O(n^2) trap)
  const manyUnclosedTags = "<div ".repeat(5000) + "id='x'>safe";
  const r3 = sanitizeMarkdownForPreview(manyUnclosedTags);
  assert.ok(r3.includes("&lt;div id='x'&gt;safe"));

  // 3. Large HTML comment (80 KiB — well under 1 MiB cap, would overflow Hermes lazy [\s\S]*?)
  const largeComment = "<!-- " + "a".repeat(80_000) + " --> visible";
  const r4 = sanitizeMarkdownForPreview(largeComment);
  assert.ok(r4.startsWith("&lt;!-- "));
  assert.ok(r4.endsWith("--&gt; visible"));

  // 4. Thousands of unclosed backticks of varying lengths
  const manyBackticks = Array.from({ length: 400 }, (_, i) => "`".repeat((i % 7) + 1) + "x").join(" ");
  const r5 = sanitizeMarkdownForPreview(manyBackticks);
  assert.ok(r5.length > 0);

  // 5. Bare <http> is escaped while true <https://...> / <http://...> autolinks are preserved
  const r6 = sanitizeMarkdownForPreview("<http> <https://paseo.sh/docs> <http://example.com/a>");
  assert.equal(r6, "&lt;http&gt; <https://paseo.sh/docs> <http://example.com/a>");

  // 6. Nested bracket unsafe link + unsafe reference link definition
  const r7 = sanitizeMarkdownForPreview(
    "[outer [click](javascript:alert(1))]\n[ref]: javascript:alert(2)",
  );
  assert.doesNotMatch(r7, /javascript:/i);
  assert.match(r7, /\[outer click\]/);
  assert.match(r7, /\[ref\]: about:blank/);

  // Must finish rapidly (< 2 seconds even on slow CI) proving linear time complexity
  assert.ok(Date.now() - t0 < 2000, `linear sanitizer took too long: ${Date.now() - t0}ms`);
});

test("getTurnReasoningText and getTurnReplyText combine reasoningParts and inline markers without duplication or loss", () => {
  const baseTurn: Turn = {
    id: "t-r1",
    turnNumber: 1,
    startedAt: "2026-11-27T01:00:00Z",
    userText: "question",
    model: "deepseek-r1",
    toolCalls: [],
    assistantParts: [],
    reasoningParts: [],
    finalAssistantText: "",
    inputRequests: [],
    errors: [],
    state: "complete",
  };

  // 1. reasoningParts containing literal 【思考】 markers must NOT be duplicated
  const t1: Turn = {
    ...baseTurn,
    reasoningParts: ["【思考】先分析上下文【/思考】"],
    assistantParts: ["最终答案"],
    finalAssistantText: "最终答案",
  };
  assert.equal(getTurnReasoningText(t1), "【思考】先分析上下文【/思考】");
  assert.equal(getTurnReplyText(t1), "最终答案");

  // 2. Both reasoningParts AND inline markers in assistantParts: neither is dropped
  const t2: Turn = {
    ...baseTurn,
    reasoningParts: ["第一段流式思考"],
    assistantParts: ["【思考】第二段内联思考【/思考】\n正式回答内容"],
    finalAssistantText: "【思考】第二段内联思考【/思考】\n正式回答内容",
  };
  assert.equal(getTurnReasoningText(t2), "第一段流式思考\n\n第二段内联思考");
  assert.equal(getTurnReplyText(t2), "正式回答内容");

  // 3. Pre-tool inline reasoning in assistantParts[0] preserved even when finalAssistantText only has post-tool text
  const t3: Turn = {
    ...baseTurn,
    assistantParts: ["【思考】工具调用前的思考【/思考】\n正在检查文件…", "检查完成。"],
    finalAssistantText: "检查完成。",
  };
  assert.equal(getTurnReasoningText(t3), "工具调用前的思考");
  assert.equal(getTurnReplyText(t3), "正在检查文件…\n\n检查完成。");
});

/**
 * Independent CommonMark-style structural oracle verifying that NO renderable
 * image opener (`![` outside fenced code / inline code spans), NO raw HTML tag
 * (outside code spans/fences and HTTP(S) autolinks), and NO unsafe URL scheme
 * survives in sanitized Markdown output.
 */
function findRenderableHazards(markdown: string): string[] {
  const hazards: string[] = [];
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  const nonFenceLines: string[] = [];

  for (const line of lines) {
    if (fenceChar === null) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (m && m[1].length <= 20 && !(m[1][0] === "`" && line.slice(m[0].length).includes("`"))) {
        fenceChar = m[1][0] as "`" | "~";
        fenceLen = m[1].length;
        continue;
      }
      nonFenceLines.push(line);
    } else {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && [...trimmed].every((c) => c === fenceChar)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  const text = nonFenceLines.join("\n");
  // Strip balanced inline backtick code spans
  let outsideCode = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let bs = 0;
      for (let k = i - 1; k >= 0 && text[k] === "\\"; k -= 1) bs += 1;
      if (bs % 2 === 0) {
        let len = 1;
        while (i + len < text.length && text[i + len] === "`") len += 1;
        const delim = "`".repeat(len);
        const close = text.indexOf(delim, i + len);
        if (close !== -1) {
          outsideCode += " ";
          i = close + len;
          continue;
        }
        outsideCode += delim;
        i += len;
        continue;
      }
    }
    outsideCode += text[i];
    i += 1;
  }

  // 1. Check for ANY unescaped `![` outside code spans/fences
  for (let p = 0; p < outsideCode.length - 1; p += 1) {
    if (outsideCode[p] === "!" && outsideCode[p + 1] === "[") {
      let bs = 0;
      for (let k = p - 1; k >= 0 && outsideCode[k] === "\\"; k -= 1) bs += 1;
      if (bs % 2 === 0) {
        hazards.push(`unescaped-image-opener at ${p}: ${outsideCode.slice(p, p + 40)}`);
      }
    }
  }

  // 2. Check for raw HTML tags like <img ...>, <script>, <iframe ...>, <!--
  const rawHtmlMatches = outsideCode.match(/<(?:!--|\/?(?:img|script|iframe|svg|picture|source|video|object|embed)\b[^>]*>)/gi);
  if (rawHtmlMatches) {
    for (const h of rawHtmlMatches) hazards.push(`raw-html: ${h}`);
  }

  // 3. Check for unsafe link destinations outside code spans
  const unsafeLinks = outsideCode.match(/\]\(\s*<?\s*(?:javascript|vbscript|data|file)\s*:/gi);
  if (unsafeLinks) {
    for (const u of unsafeLinks) hazards.push(`unsafe-link: ${u}`);
  }

  return hazards;
}

test("sanitizeMarkdownForPreview neutralizes all CommonMark/GFM image forms (nested brackets, escaped ], code in alt, shortcut/collapsed/multiline refs, badges, multiline <img>)", () => {
  const cases: Array<{ name: string; input: string; expectContain?: RegExp }> = [
    {
      name: "nested alt brackets",
      input: "看图：![outer [inner] alt](https://evil.example/nested.png)",
      expectContain: /\[图片: outer \(inner\) alt\]\(https:\/\/evil\.example\/nested\.png\)/,
    },
    {
      name: "escaped closing bracket in alt",
      input: "看图：![a\\]b](https://evil.example/escaped.png)",
      expectContain: /\[图片: a\]b\]|https:\/\/evil\.example\/escaped\.png/,
    },
    {
      name: "inline code span containing ] inside image alt",
      input: "看图：![`]` code](https://evil.example/code-alt.png)",
      expectContain: /https:\/\/evil\.example\/code-alt\.png/,
    },
    {
      name: "shortcut reference image with definition",
      input: "引用：![img]\n\n[img]: https://evil.example/shortcut.png",
      expectContain: /\[图片: img\]/,
    },
    {
      name: "collapsed reference image with definition",
      input: "折叠：![logo][]\n\n[logo]: https://evil.example/collapsed.png",
      expectContain: /\[图片: logo\]/,
    },
    {
      name: "full reference image with multi-line definition",
      input: "多行定义：![diagram][ref-1]\n\n[ref-1]:\n  https://evil.example/multiline-ref.png",
      expectContain: /\[图片: diagram\]/,
    },
    {
      name: "image nested inside clickable link (GitHub badge)",
      input: "[![build](https://evil.example/badge.svg)](https://safe.example/repo)",
      expectContain: /\[图片: build\]\(https:\/\/safe\.example\/repo\)/,
    },
    {
      name: "image nested inside image alt",
      input: "![outer ![inner](https://evil.example/a.png)](https://evil.example/b.png)",
    },
    {
      name: "even backslashes before ![ (unescaped image)",
      input: "\\\\![pixel](https://evil.example/bs.png)",
      expectContain: /https:\/\/evil\.example\/bs\.png/,
    },
    {
      name: "multi-line image syntax",
      input: "![line1\nline2](https://evil.example/multi.png)",
      expectContain: /\[图片: line1 line2\]\(https:\/\/evil\.example\/multi\.png\)/,
    },
    {
      name: "multi-line raw HTML img tag",
      input: '<img\n  src="https://evil.example/raw.png"\n  onerror="alert(1)"\n/>',
      expectContain: /&lt;img/,
    },
    {
      name: "shortcut ![unmatched] with no definition still cannot open an image",
      input: "text ![unmatched] tail",
    },
    {
      name: "safe link and safe code blocks preserved alongside hostile images",
      input: [
        "普通链接：[Paseo](https://paseo.sh/docs)",
        "行内代码：`![ok](https://example.com/code.png)`",
        "```md",
        "![in-fence](https://example.com/fence.png)",
        "```",
        "危险：![track](https://evil.example/p.gif)",
      ].join("\n"),
      expectContain: /\[Paseo\]\(https:\/\/paseo\.sh\/docs\)/,
    },
  ];

  for (const tc of cases) {
    const out = sanitizeMarkdownForPreview(tc.input);
    const hazards = findRenderableHazards(out);
    assert.deepEqual(hazards, [], `${tc.name} left renderable hazards: ${hazards.join("; ")}\noutput=${out}`);
    if (tc.expectContain) {
      assert.match(out, tc.expectContain, `${tc.name} missing expected preserved content`);
    }
  }
});

test("sanitizeMarkdownForPreview scales linearly (O(n)) and completes well under 2s on adversarial ~1 MiB inputs", () => {
  const measure = (fn: () => string): { ms: number; out: string } => {
    const t0 = performance.now();
    const out = fn();
    return { ms: performance.now() - t0, out };
  };

  // 1. Unclosed HTML comments scaling test (previously quadratic: 640 KB took ~55 seconds!)
  const commentSizes = [80_000, 160_000, 320_000, 640_000, 1_000_000];
  const commentTimes: Array<{ bytes: number; ms: number }> = [];
  for (const targetBytes of commentSizes) {
    const repeats = Math.floor((targetBytes - 2) / 4);
    const payload = "<!--".repeat(repeats) + "x>";
    const { ms, out } = measure(() => sanitizeMarkdownForPreview(payload));
    assert.ok(out.startsWith("&lt;!--"));
    assert.ok(ms < 2000, `unclosed comments (${payload.length} chars) took ${ms.toFixed(1)}ms (>2000ms)`);
    commentTimes.push({ bytes: payload.length, ms });
  }
  // Doubling from 320 KB -> 640 KB must stay plausibly linear (< 3.2x, not ~4x quadratic)
  const t320 = commentTimes[2].ms;
  const t640 = commentTimes[3].ms;
  assert.ok(
    t640 < Math.max(t320 * 3.5, 40),
    `unclosed comments doubling ratio too high (non-linear): 320KB=${t320.toFixed(1)}ms, 640KB=${t640.toFixed(1)}ms`,
  );

  // 2. Unclosed angle-bracket links (~1 MiB)
  const angleLinks500k = "[a](<".repeat(100_000) + ">)";
  const angleLinks1m = "[a](<".repeat(200_000) + ">)";
  const rAngle500k = measure(() => sanitizeMarkdownForPreview(angleLinks500k));
  const rAngle1m = measure(() => sanitizeMarkdownForPreview(angleLinks1m));
  assert.ok(rAngle1m.ms < 2000, `unclosed angle links (1MB) took ${rAngle1m.ms.toFixed(1)}ms`);
  assert.ok(rAngle1m.ms < Math.max(rAngle500k.ms * 3.5, 50), `angle links non-linear: 500KB=${rAngle500k.ms.toFixed(1)}ms, 1MB=${rAngle1m.ms.toFixed(1)}ms`);

  // 3. Unclosed bare Markdown links (~1 MiB)
  const bareLinks1m = "[label](".repeat(125_000) + "x)";
  const rBare1m = measure(() => sanitizeMarkdownForPreview(bareLinks1m));
  assert.ok(rBare1m.ms < 2000, `unclosed bare links (1MB) took ${rBare1m.ms.toFixed(1)}ms`);

  // 4. Unclosed backticks of many distinct lengths + nested brackets (~1 MiB)
  const unit = "`a``b```c````d`````e[[[a]]](x)";
  const mixed1m = unit.repeat(Math.floor(1_000_000 / unit.length));
  const rMixed1m = measure(() => sanitizeMarkdownForPreview(mixed1m));
  assert.ok(rMixed1m.ms < 2000, `mixed backticks/delimiters (1MB) took ${rMixed1m.ms.toFixed(1)}ms`);
  assert.deepEqual(findRenderableHazards(rMixed1m.out), []);

  // 5. Unclosed raw HTML tags followed by '>' (~1 MiB)
  const tags1m = "<div ".repeat(200_000) + ">";
  const rTags1m = measure(() => sanitizeMarkdownForPreview(tags1m));
  assert.ok(rTags1m.ms < 2000, `unclosed tags (1MB) took ${rTags1m.ms.toFixed(1)}ms`);

  console.log(
    "MD_BENCH_MS",
    JSON.stringify({
      comments: commentTimes.map((c) => ({ chars: c.bytes, ms: Number(c.ms.toFixed(1)) })),
      angleLinks500kMs: Number(rAngle500k.ms.toFixed(1)),
      angleLinks1mMs: Number(rAngle1m.ms.toFixed(1)),
      bareLinks1mMs: Number(rBare1m.ms.toFixed(1)),
      mixedBackticks1mMs: Number(rMixed1m.ms.toFixed(1)),
      unclosedTags1mMs: Number(rTags1m.ms.toFixed(1)),
    }),
  );
});

test("live streaming inline DeepSeek reasoning markers never leak into reply (including unclosed, partial open/close tags, cancelled turns, and malformed completed text)", () => {
  const makeTurn = (state: string, assistantParts: string[], reasoningParts: string[] = []): Turn => ({
    id: "t-stream",
    turnNumber: 1,
    startedAt: "2026-11-27T02:00:00Z",
    userText: "explain",
    model: "openrouter/provider/deepseek-r1",
    toolCalls: [],
    assistantParts,
    reasoningParts,
    finalAssistantText: assistantParts.join("\n\n"),
    inputRequests: [],
    errors: [],
    state,
  });

  // 1. Reproduced live streaming case: unclosed 【思考】 in running turn
  const streaming1 = makeTurn("running", ["before 【思考】private reasoning still streaming"]);
  assert.equal(getTurnReplyText(streaming1), "before");
  assert.equal(getTurnReasoningText(streaming1), "private reasoning still streaming");

  // 2. Unclosed [思考] in running turn
  const streaming2 = makeTurn("running", ["intro [思考]step 1\nstep 2"]);
  assert.equal(getTurnReplyText(streaming2), "intro");
  assert.equal(getTurnReasoningText(streaming2), "step 1\nstep 2");

  // 3. Partial closing tag while streaming reasoning must not flicker raw half-marker
  for (const partial of ["【", "【/", "【/思", "【/思考"]) {
    const t = makeTurn("running", [`before 【思考】thinking content${partial}`]);
    assert.equal(getTurnReplyText(t), "before");
    assert.equal(getTurnReasoningText(t), "thinking content");
  }

  // 4. Partial opening tag at end of streaming reply is held back cleanly; ordinary `[1]` stays visible
  for (const partial of ["【", "【思", "【思考", "[思", "[思考"]) {
    const t = makeTurn("running", [`before ${partial}`]);
    assert.equal(getTurnReplyText(t), "before");
    assert.equal(getTurnReasoningText(t), "");
  }
  const normalBracket = makeTurn("running", ["see item [1]"]);
  assert.equal(getTurnReplyText(normalBracket), "see item [1]");

  // 5. Cancelled/errored turn interrupted mid-reasoning keeps reasoning in collapsible section without leaking marker
  const cancelled = makeTurn("cancelled", ["before 【思考】cut off mid-thought"]);
  assert.equal(getTurnReplyText(cancelled), "before");
  assert.equal(getTurnReasoningText(cancelled), "cut off mid-thought");

  // 6. Completed turn with closed block + malformed unclosed mention preserves ALL completed valid content
  const completedMalformed = makeTurn("complete", [
    "【思考】real reasoning【/思考】\nFinal answer mentions 【思考】 syntax",
  ]);
  assert.equal(getTurnReasoningText(completedMalformed), "real reasoning");
  assert.equal(getTurnReplyText(completedMalformed), "Final answer mentions 【思考】 syntax");

  // 7. Interleaved markers preserve chronological order without loss or duplication
  const interleaved = makeTurn("complete", [
    "【思考】first【/思考】part1 [思考]second[/思考] part2",
  ]);
  assert.equal(getTurnReasoningText(interleaved), "first\n\nsecond");
  assert.equal(getTurnReplyText(interleaved), "part1  part2");
});

test("sanitizeMarkdownForPreview neutralizes HTML-entity, hex, named-entity, backslash, and control-whitespace encoded unsafe URL schemes without breaking safe https links or fences", () => {
  const encodedUnsafeCases = [
    "[click](javascript&#58;alert(1))",
    "[click](java&#x73;cript:alert(1))",
    "[click](javascript&colon;alert(1))",
    "[click][r]\n\n[r]: javascript&#58;alert(1)",
    "[click](file&#58;///C:/secret.txt)",
    "[click](data&#58;text/html,hello)",
    "[click](vb&#x73;cript&#58;msgbox(1))",
    "[click](&#x09;java&#10;script&Tab;&colon;alert(1))",
    "[click](<javascript&#58;alert(1)>)",
    "[click](javascript\\:alert(1))",
    "[click][r2]\n\n[r2]: <data&colon;text/html,hi>",
    "<javascript:alert(1)>",
    "<file:///C:/secret.txt>",
  ];

  for (const input of encodedUnsafeCases) {
    const out = sanitizeMarkdownForPreview(input);
    const hazards = findRenderableHazards(out);
    assert.deepEqual(hazards, [], `input left renderable hazard: ${input} -> ${out}`);
    // Ensure no encoded or raw active unsafe link/autolink remains
    assert.doesNotMatch(out, /\]\([^)]*(?:&#58;|&#x73;|&colon;|javascript|vbscript|file:|data:)/i, `unsafe inline link survived: ${out}`);
    assert.doesNotMatch(out, /^\[r\d*\]:\s*<?[^a\n]*(?:javascript|data|file|vbscript)/im, `unsafe ref def survived: ${out}`);
    assert.doesNotMatch(out, /<(?:javascript|file):/i, `unsafe autolink survived: ${out}`);
  }

  // Ordinary https links (including query strings with `&` and colons) and fenced code stay intact
  const safeDoc = [
    "# Docs",
    "",
    "[safe](https://example.test/path?a=1&b=2&ref=foo:bar)",
    "[rel](/docs/javascript:demo)",
    "<https://paseo.sh/docs>",
    "",
    "```md",
    "[literal](javascript&#58;alert(1))",
    "![literal](https://example.test/a.png)",
    "```",
  ].join("\n");
  assert.equal(sanitizeMarkdownForPreview(safeDoc), safeDoc);
});

test("Batch-2 audit formatters: streaming tool status, lone-surrogate SHA-256 parity, fenced reasoning markers, NaN/negative guards, and root path normalization", () => {
  // 1. Active tool statuses ("streaming", "in-progress", "executing") must NOT render as completed
  for (const activeStatus of ["streaming", "in-progress", "executing", "running"]) {
    const disp = toolStatusDisplay(activeStatus);
    assert.equal(disp.tone, "active", `${activeStatus} must have active tone`);
    assert.equal(disp.symbol, "…");
    assert.equal(disp.label, "运行中");
  }
  assert.equal(toolStatusDisplay("complete").tone, "ok");

  // 2. Lone UTF-16 surrogates in hashPendingMessageText must match Node's UTF-8 SHA-256 bit-for-bit
  const loneHigh = "before\uD800after";
  const loneLow = "before\uDC00after";
  const validPair = "emoji 😀 中文";
  for (const sample of [loneHigh, loneLow, validPair, "\uD800\uD800\uDC00"]) {
    const expected = crypto.createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(hashPendingMessageText(sample), expected, `SHA-256 parity failed for ${JSON.stringify(sample)}`);
  }

  // 3. Inline reasoning markers inside Markdown fenced code blocks stay in reply (never extracted as reasoning),
  //    and malformed unclosed marker on completed turn does not swallow subsequent genuine closed reasoning.
  const baseTurn: Turn = {
    id: "t-audit-fmt",
    turnNumber: 1,
    startedAt: "2026-11-29T05:00:00Z",
    userText: "explain markers",
    model: "claude-opus-4.5",
    finalAssistantText: "",
    state: "complete",
    toolCalls: [],
    assistantParts: [],
    reasoningParts: [],
    inputRequests: [],
    errors: [],
  };
  const fencedTurn: Turn = {
    ...baseTurn,
    assistantParts: [
      "【思考】真实思考【/思考】\n示例：\n```md\n【思考】代码块内原文【/思考】\n```\n正文结束",
    ],
  };
  const parts = getTurnDisplayParts(fencedTurn);
  assert.equal(parts.reasoning, "真实思考");
  assert.ok(parts.reply.includes("【思考】代码块内原文【/思考】"), "fenced code block markers must stay untouched in reply");
  assert.equal(getTurnReplyText(fencedTurn), parts.reply);
  assert.equal(getTurnReasoningText(fencedTurn), parts.reasoning);

  const postUnclosedTurn: Turn = {
    ...baseTurn,
    assistantParts: ["提到未闭合的 [思考] 标签，之后【思考】第二段有效思考【/思考】正文结论"],
  };
  const parts2 = getTurnDisplayParts(postUnclosedTurn);
  assert.equal(parts2.reasoning, "第二段有效思考");
  assert.ok(parts2.reply.includes("正文结论"));

  // 4. NaN / Infinity / negative numbers never render "NaN" or negative timestamps
  assert.equal(
    formatTurnUsageLine({
      model: "m",
      inputTokens: Number.NaN,
      outputTokens: Number.POSITIVE_INFINITY,
      cacheReadTokens: null,
      credits: Number.NaN,
      sessionCredits: null,
      cost: -5,
      durationMs: Number.NaN,
    }),
    "",
  );
  assert.equal(
    formatSessionUsageLine({
      totalCredits: Number.POSITIVE_INFINITY,
      totalInputTokens: Number.NaN,
      totalOutputTokens: -1,
      totalCacheReadTokens: null,
      totalCost: Number.NaN,
      hasCredits: true,
    }),
    "",
  );
  assert.equal(formatRelativeTimeZh("not-a-date"), "");

  // 5. Root path "/" is preserved rather than stripped to ""
  assert.equal(normalizePathForMatch("/"), "/");
  assert.equal(normalizePathForMatch("///"), "/");
  assert.equal(normalizePathForMatch("/repo/sub/"), "/repo/sub");
});

test("Rework L2 & L3: sliceCodePoints/truncateCodePoints never split UTF-16 surrogate pairs, and setBoundedMapEntry enforces LRU capacity with eviction guards", () => {
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  // Emoji (🚀 = 2 UTF-16 code units) & CJK Extension B (𠮷 = 2 UTF-16 code units) right at truncation boundary
  const emojiBoundary = `${"a".repeat(79)}🚀尾`;
  const sliced80 = sliceCodePoints(emojiBoundary, 80);
  assert.equal(sliced80, `${"a".repeat(79)}🚀`);
  assert.equal(loneSurrogateRe.test(sliced80), false, "must never leave lone surrogate at Emoji boundary");

  const cjkExtB = `${"中".repeat(9)}𠮷后面`;
  const trunc10 = truncateCodePoints(cjkExtB, 10);
  assert.equal(trunc10, `${"中".repeat(9)}𠮷…`);
  assert.equal(loneSurrogateRe.test(trunc10), false, "must never leave lone surrogate at CJK Ext-B boundary");

  assert.equal(truncateCodePoints("短文本🚀", 10), "短文本🚀", "must not append ellipsis when not truncated");
  assert.equal(sliceCodePoints("abc", 0), "");

  // Bounded LRU Map helper enforces maxEntries & respects canEvict guard
  assert.equal(DEFAULT_BOUNDED_MAP_MAX, 256);
  const m = new Map<string, { pinned: boolean; v: number }>();
  setBoundedMapEntry(m, "pinned-0", { pinned: true, v: 0 }, 3, (_k, val) => !val.pinned);
  setBoundedMapEntry(m, "k1", { pinned: false, v: 1 }, 3, (_k, val) => !val.pinned);
  setBoundedMapEntry(m, "k2", { pinned: false, v: 2 }, 3, (_k, val) => !val.pinned);
  // Refresh k1 so k2 becomes oldest evictable
  setBoundedMapEntry(m, "k1", { pinned: false, v: 10 }, 3, (_k, val) => !val.pinned);
  setBoundedMapEntry(m, "k3", { pinned: false, v: 3 }, 3, (_k, val) => !val.pinned);
  assert.equal(m.size, 3);
  assert.equal(m.has("pinned-0"), true, "pinned/in-flight key must never be evicted");
  assert.equal(m.has("k2"), false, "oldest unpinned LRU key must be evicted first");
  assert.equal(m.get("k1")?.v, 10);
  assert.equal(m.has("k3"), true);
});

test("Rework2 M5 & Proactive: Grapheme-cluster helpers preserve flags/ZWJ/combining/skin-tone clusters consistently and resolveBottomSafeAreaPadding honors host inset", () => {
  // Regional indicator flag 🇨🇳 (2 code points, 4 UTF-16 units, 1 grapheme)
  assert.equal(countGraphemes("abc🇨🇳def"), 7);
  assert.equal(sliceGraphemes("abc🇨🇳def", 4), "abc🇨🇳");
  assert.equal(truncateGraphemes("abc🇨🇳def", 4), "abc🇨🇳…");
  assert.equal(hasMoreGraphemesThan("abc🇨🇳", 4), false);
  assert.equal(hasMoreGraphemesThan("abc🇨🇳!", 4), true);

  // ZWJ family 👨‍👩‍👧‍👦 (7 code points, 11 UTF-16 units, 1 grapheme)
  const family = "👨‍👩‍👧‍👦";
  assert.equal(countGraphemes(`a${family}b`), 3);
  assert.equal(sliceGraphemes(`a${family}b`, 2), `a${family}`);
  assert.equal(truncateGraphemes(`a${family}b`, 2), `a${family}…`);
  // 200 family emojis = 2200 UTF-16 code units, yet ONLY 200 graphemes -> must NOT trigger spurious truncation at limit 360!
  const manyFamilies = family.repeat(200);
  assert.ok(manyFamilies.length > 360);
  assert.equal(hasMoreGraphemesThan(manyFamilies, 360), false);
  assert.equal(truncateGraphemes(manyFamilies, 360), manyFamilies);

  // Combining accent e\u0301 & variation selector ❤️ & skin-tone modifier 👍🏽
  assert.equal(countGraphemes("abce\u0301x"), 5);
  assert.equal(sliceGraphemes("abce\u0301x", 4), "abce\u0301");
  assert.equal(sliceGraphemes("ok❤️!", 3), "ok❤️");
  assert.equal(sliceGraphemes("go👍🏽!", 3), "go👍🏽");

  // Backward-compatible aliases also preserve grapheme clusters
  assert.equal(sliceCodePoints("abc🇨🇳def", 4), "abc🇨🇳");
  assert.equal(truncateCodePoints(`a${family}b`, 2), `a${family}…`);

  // setBoundedMapEntry invokes onEvict atomically for every evicted key
  const evicted: string[] = [];
  const capMap = new Map<string, number>();
  setBoundedMapEntry(capMap, "a", 1, 2, undefined, (k) => evicted.push(k));
  setBoundedMapEntry(capMap, "b", 2, 2, undefined, (k) => evicted.push(k));
  setBoundedMapEntry(capMap, "c", 3, 2, undefined, (k) => evicted.push(k));
  assert.deepEqual(evicted, ["a"]);

  // resolveBottomSafeAreaPadding honors host inset when provided, collapses to 8 when keyboard active
  assert.equal(
    resolveBottomSafeAreaPadding({ compact: true, keyboardActive: true, hostBottomInset: 34 }),
    8,
  );
  assert.equal(
    resolveBottomSafeAreaPadding({ compact: true, keyboardActive: false, hostBottomInset: 34 }),
    34,
  );
  assert.equal(
    resolveBottomSafeAreaPadding({ compact: true, keyboardActive: false, hostBottomInset: 0 }),
    12,
  );
  assert.equal(
    resolveBottomSafeAreaPadding({ compact: true, keyboardActive: false, hostBottomInset: null, fallbackCompact: 22 }),
    22,
  );
  assert.equal(
    resolveBottomSafeAreaPadding({ compact: false, keyboardActive: false, hostBottomInset: null }),
    12,
  );
});
