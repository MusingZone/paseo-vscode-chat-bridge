import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { Turn } from "../shared/contracts";
import {
  DEFAULT_BOUNDED_MAP_MAX,
  countGraphemes,
  formatElapsedClock,
  formatFileSizeShort,
  formatModelAndThinkingDisplay,
  formatOutputTokenRate,
  formatRelativeTimeZh,
  formatSessionUsageLine,
  formatTurnRuntimeStatus,
  formatTurnThinkingDetail,
  formatTurnIdentityLine,
  formatTurnIdentityWithThinking,
  formatTurnUsageLine,
  getTurnDisplayParts,
  getTurnReasoningText,
  getTurnReplyText,
  hasMoreGraphemesThan,
  hashPendingMessageText,
  normalizePathForMatch,
  resolveCopilotTurnPromotion,
  resolveTurnModelMismatch,
  resolveTurnThinkingMismatch,
  setBoundedMapEntry,
  sliceCodePoints,
  sliceGraphemes,
  summarizeToolCallsZh,
  toolStatusDisplay,
  truncateCodePoints,
  truncateGraphemes,
} from "../shared/formatters";
import {
  extractFileLinksFromMarkdown,
  extractPromptFileLinks,
  inferToolCallFileTarget,
  parseFileLinkTarget,
  parsePromptFileLinkSegments,
  resolveFileLinkPathFromBase,
  splitMarkdownIntoInteractiveBlocks,
} from "../shared/file-links";
import { resolveBottomSafeAreaPadding } from "../client/keyboard-layout";
import { htmlToSafeMarkdown, looksLikeHtmlDocument } from "../shared/html-preview";
import { sanitizeMarkdownForPreview } from "../shared/markdown";

test("Fusion identity and published promotion labels keep selection, execution, and billing distinct", () => {
  const usage = {
    model: "gpt-5.1",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 50,
    credits: 1.5,
    sessionCredits: null,
    cost: null,
    durationMs: null,
  };
  const fusion = {
    startedAt: "2026-12-11T12:00:00Z",
    completedAt: "2026-12-11T12:01:00Z",
    requestedModel: "auto",
    requestedThinking: "fusion-max",
    thinking: "fusion-max",
    model: "gpt-5.1",
    usage,
  };
  assert.equal(formatTurnIdentityWithThinking(fusion, "copilotcli"), "Fusion Max → gpt-5.1");
  assert.equal(formatTurnIdentityWithThinking(fusion, "other-provider"), "gpt-5.1");
  assert.equal(formatModelAndThinkingDisplay("auto", "route-opaque", "copilotcli", { thinkingLabel: "High" }), "Fusion High");
  assert.equal(formatModelAndThinkingDisplay("auto", "route-opaque", "copilotcli"), "Fusion route-opaque");
  assert.equal(formatTurnIdentityWithThinking({ ...fusion, requestedThinking: "route-opaque" }, "copilotcli", { thinkingLabel: "Max" }), "Fusion Max → gpt-5.1");
  assert.equal(formatTurnIdentityWithThinking({ ...fusion, requestedModel: "route-opaque", requestedThinking: null, thinking: null }, "copilotcli", { fusionRouter: true, thinkingLabel: "Max" }), "Fusion Max → gpt-5.1");
  assert.equal(resolveTurnModelMismatch({ requestedModel: "route-opaque", model: "gpt-5.1", usage: null }, { fusionRouter: true }), null);
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, requestedModel: "route-opaque" }, "copilotcli", { fusionRouter: true })?.badge, "7折活动");
  assert.deepEqual(resolveTurnModelMismatch({ requestedModel: "confusion", model: "gpt-5.1", usage: null }), { requestedModel: "confusion", actualModel: "gpt-5.1" });
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, requestedModel: "confusion" }, "copilotcli"), null);
  assert.equal(formatModelAndThinkingDisplay("confusion", "high", "copilotcli"), "confusion · high");
  assert.equal(formatModelAndThinkingDisplay("auto", "high", "copilotcli", { fusionRouter: false }), "auto · high");
  assert.equal(resolveCopilotTurnPromotion(fusion, "copilotcli")?.badge, "7折活动");
  assert.match(
    resolveCopilotTurnPromotion(fusion, "copilotcli")!.details.join(" "),
    /付费 Copilot.*实际计量.*不再另行折算/,
  );
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, startedAt: "2026-12-08T23:59:59Z" }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, completedAt: "2027-01-01T00:00:00Z" }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, startedAt: null }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...fusion, usage: { ...usage, credits: null } }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion(fusion, "other-provider"), null);

  const mai = {
    ...fusion,
    requestedModel: "mai-code-2",
    model: "mai-code-2",
    usage: { ...usage, model: "mai-code-2" },
  };
  assert.equal(resolveCopilotTurnPromotion(mai, "copilotcli")?.badge, "限时优惠");
  assert.match(resolveCopilotTurnPromotion(mai, "copilotcli")!.details.join(" "), /5 折/);
  assert.ok(resolveCopilotTurnPromotion({ ...mai, requestedModel: "mai-code-2-flash", usage: { ...usage, model: "mai-code-2-flash" } }, "copilotcli"));
  assert.equal(resolveCopilotTurnPromotion({ ...mai, completedAt: "2027-05-17T00:00:00Z" }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...mai, requestedModel: "mai-code-1.1-flash", usage: { ...usage, model: "mai-code-1.1-flash" } }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...mai, requestedModel: ["customendpoint", "test-vendor/mai-code-2"].join("/") }, "copilotcli"), null);
  assert.equal(resolveCopilotTurnPromotion({ ...mai, requestedModel: null }, "copilotcli"), null);
  const fusionMai = { ...mai, requestedModel: "auto" };
  assert.match(resolveCopilotTurnPromotion(fusionMai, "copilotcli")!.details.join(" "), /叠加.*实际计量/);
  const gemini = { ...mai, requestedModel: "gemini-3.8-flash", usage: { ...usage, model: "gemini-3.8-flash" } };
  assert.match(resolveCopilotTurnPromotion(gemini, "copilotcli")!.details.join(" "), /限时价格/);
  assert.equal(resolveTurnModelMismatch({ requestedModel: "fusion-high", model: "gpt-5.1", usage: null }), null);
});

test("richOnlyForFileLinks keeps long documents as merged host Markdown and only file-link paragraphs as rich lines", () => {
  const plain = Array.from({ length: 300 }, (_, i) => `Paragraph ${i} plain text.`).join("\n\n");
  const markdown = `${plain}\n\nSee [report](docs/report.md#L3) for details.\n\n${plain}`;

  const full = splitMarkdownIntoInteractiveBlocks(markdown);
  assert.ok(full.plainRichLineCount >= 600);

  const doc = splitMarkdownIntoInteractiveBlocks(markdown, { richOnlyForFileLinks: true });
  const rich = doc.blocks.filter((block) => block.kind === "rich");
  assert.equal(rich.length, 1);
  assert.equal(doc.plainRichLineCount, 0);
  assert.ok(doc.hasInteractiveInlineLinks);
  assert.ok(doc.blocks.length <= 3, `expected merged markdown chunks, got ${doc.blocks.length}`);
  assert.equal(doc.fileRefs[0]?.path, "docs/report.md");
});

test("file-link underscores and snake_case identifiers stay in deterministic rich blocks", () => {
  const markdown = [
    "- [dmr_btg_flow.py](<C:/Work/kayak/cbnt/dmr_btg_flow.py>)",
    "- [FILE_MANIFEST.csv](<C:/Work/FILE_MANIFEST.csv>)",
    "- 状态字段是 `ready_for_execution`，目标已登记。",
  ].join("\n");
  const split = splitMarkdownIntoInteractiveBlocks(markdown);
  assert.deepEqual(
    split.blocks.map((block) => block.kind),
    ["rich"],
    "underscores inside paths, labels, identifiers, and inline code must not create host Markdown fragments",
  );
  assert.equal(split.fileRefs.length, 2);

  const emphasized = splitMarkdownIntoInteractiveBlocks("_真正需要强调的文字_");
  assert.equal(
    emphasized.blocks[0]?.kind,
    "markdown",
    "real Markdown emphasis must still use the host renderer",
  );
});

test("resolveFileLinkPathFromBase keeps relative document links anchored to the opened file", () => {
  assert.equal(
    resolveFileLinkPathFromBase("C:\\Work\\Docs\\index.html", "../report.md"),
    "c:/Work/report.md".toLowerCase(),
  );
  assert.equal(
    resolveFileLinkPathFromBase("/srv/project/docs/index.md", "./assets/diagram.svg"),
    "/srv/project/docs/assets/diagram.svg",
  );
  assert.equal(
    resolveFileLinkPathFromBase("/srv/project/docs/index.md", "C:\\Other\\report.md"),
    null,
  );
  assert.equal(resolveFileLinkPathFromBase(null, "report.md"), null);
});

test("htmlToSafeMarkdown renders inert phone-readable content and removes active or fetched resources", () => {
  const html = [
    "<!doctype html>",
    "<html><head><style>body { color: red }</style><script>secretCall()</script></head>",
    "<body><h1>结果概览</h1><p>普通 <strong>粗体</strong> 内容。</p>",
    "<ul><li><a href=\"https://paseo.sh/docs\">Paseo 文档</a></li>",
    "<li><a href=\"docs/report.md#L4\">本地报告</a></li>",
    "<li><a href=\"javascript:alert(1)\">危险链接</a></li></ul>",
    "<img src=\"https://tracker.invalid/pixel.png\" alt=\"结构图\" onerror=\"alert(1)\">",
    "<iframe src=\"https://evil.invalid\"></iframe><p>尾部</p></body></html>",
  ].join("");
  assert.equal(looksLikeHtmlDocument(html), true);
  const rendered = htmlToSafeMarkdown(html);
  assert.match(rendered, /^# 结果概览/m);
  assert.match(rendered, /\*\*粗体\*\*/);
  assert.match(rendered, /\[Paseo 文档\]\(https:\/\/paseo\.sh\/docs\)/);
  assert.match(rendered, /\[本地报告\]\(docs\/report\.md#L4\)/);
  assert.match(rendered, /图片：结构图/);
  assert.match(rendered, /危险链接/);
  assert.match(rendered, /尾部/);
  assert.doesNotMatch(rendered, /secretCall|color: red|tracker\.invalid|evil\.invalid|javascript:|onerror|iframe/i);
});

test("looksLikeHtmlDocument ignores complete HTML examples inside Markdown fences", () => {
  const markdown = [
    "下面是一段源码示例：",
    "",
    "```html",
    "<!doctype html>",
    "<html><body><main><p>仅作示例</p></main></body></html>",
    "```",
  ].join("\n");
  assert.equal(looksLikeHtmlDocument(markdown), false);
  assert.equal(
    looksLikeHtmlDocument(`${markdown}\n\n<section>正文中的真实 HTML</section><article>真实区块</article>`),
    true,
  );
});

test("htmlToSafeMarkdown caps phone preview work at 32K characters", () => {
  const rendered = htmlToSafeMarkdown(
    `<main><p>${"手机报告".repeat(20_000)}</p></main>`,
  );
  assert.ok(rendered.length < 40_000);
  assert.match(rendered, /HTML 内容超过 32K 字符/);
});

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
  assert.equal(getTurnReplyText(t3), "正在检查文件…\n检查完成。");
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

test("turn display parts separate assistant process output from the final post-tool result without changing full reply text", () => {
  const base: Turn = {
    id: "turn-process-final",
    turnNumber: 1,
    startedAt: "2026-12-06T04:20:00Z",
    userText: "调查并总结",
    model: "mai-code-2",
    finalAssistantText: "## 最终结果\n\n问题已修复。",
    state: "complete",
    toolCalls: [],
    assistantParts: [
      "我先检查数据来源。",
      "已找到服务端排序覆盖客户端。",
      "## 最终结果\n\n问题已修复。",
    ],
    reasoningParts: ["需要定位排序层"],
    inputRequests: [],
    errors: [],
  };

  const split = getTurnDisplayParts(base);
  assert.equal(
    split.intermediate,
    "我先检查数据来源。\n已找到服务端排序覆盖客户端。",
  );
  assert.equal(split.final, "## 最终结果\n\n问题已修复。");
  assert.equal(
    split.reply,
    "我先检查数据来源。\n已找到服务端排序覆盖客户端。\n## 最终结果\n\n问题已修复。",
  );
  assert.equal(split.reasoning, "需要定位排序层");
  assert.equal(getTurnReplyText(base), split.reply, "full reply remains monotonic");

  for (const state of ["cancelled", "error"] as const) {
    const terminal = getTurnDisplayParts({ ...base, state });
    assert.equal(
      terminal.intermediate,
      split.intermediate,
      `${state} must not collapse pre-tool process output into only the final answer`,
    );
    assert.equal(terminal.final, split.final);
  }

  const multiPartFinal: Turn = {
    ...base,
    assistantParts: ["过程 A", "过程 B", "结论第一段。", "结论第二段。"],
    finalAssistantText: "结论第一段。\n\n结论第二段。",
  };
  const multiPartSplit = getTurnDisplayParts(multiPartFinal);
  assert.equal(multiPartSplit.intermediate, "过程 A\n过程 B");
  assert.equal(multiPartSplit.final, "结论第一段。\n\n结论第二段。");
  assert.equal(
    multiPartSplit.reply,
    "过程 A\n过程 B\n结论第一段。\n结论第二段。",
    "different server/client separators must not erase the process/final boundary",
  );

  const undelimited: Turn = {
    ...base,
    assistantParts: ["普通的单段回复。"],
    finalAssistantText: "普通的单段回复。",
  };
  const plain = getTurnDisplayParts(undelimited);
  assert.equal(plain.intermediate, "");
  assert.equal(plain.final, "普通的单段回复。");
  assert.equal(plain.reply, plain.final);

  const uncertainBoundary: Turn = {
    ...base,
    assistantParts: ["过程 A", "结果 B"],
    finalAssistantText: "结果 C",
  };
  const fallback = getTurnDisplayParts(uncertainBoundary);
  assert.equal(
    fallback.intermediate,
    "",
    "a non-suffix final must not be guessed as an exact boundary",
  );
  assert.equal(fallback.final, "过程 A\n结果 B");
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
  assert.equal(
    formatTurnIdentityLine({
      model: "claude-opus-4.6",
      thinking: "high",
      thinkingSource: "explicit",
      usage: {
        model: "claude-opus-4.6",
        inputTokens: 2000,
        outputTokens: 400,
        cacheReadTokens: 1600,
        credits: 1.5,
        sessionCredits: 1.5,
        cost: null,
        durationMs: 3200,
        modelCallCount: 3,
      },
    }),
    "claude-opus-4.6 · high",
  );
  assert.equal(
    formatTurnIdentityLine({
      model: "mai-code-2",
      requestedThinking: "max",
      requestedThinkingSource: "explicit",
      thinking: null,
      thinkingSource: "host_unexposed",
      usage: null,
    }),
    "mai-code-2 · max",
  );
  // formatTurnIdentityWithThinking — model+tier grouped with parens
  assert.equal(
    formatTurnIdentityWithThinking({
      model: "claude-opus-4.6",
      thinking: "xhigh",
      usage: { model: "claude-opus-4.6" } as any,
    }),
    "claude-opus-4.6 (xhigh)",
  );
  assert.equal(
    formatTurnIdentityWithThinking({
      model: "mai-code-2",
      requestedThinking: "max",
      thinking: null,
      usage: null,
    }),
    "mai-code-2 (max)",
  );
  assert.equal(
    formatTurnThinkingDetail({
      thinking: null,
      thinkingSource: "host_unexposed",
      requestedThinking: "max",
      requestedThinkingSource: "explicit",
    }),
    "档位 max（手动指定；宿主未回显，无法独立验证实际生效）",
  );
  assert.deepEqual(
    resolveTurnThinkingMismatch({
      requestedThinking: "max",
      thinking: "high",
    }),
    { requestedThinking: "max", actualThinking: "high" },
  );
  assert.equal(
    resolveTurnThinkingMismatch({
      requestedThinking: "max",
      thinking: null,
    }),
    null,
    "host omission is unverified, not proof of a tier mismatch",
  );
  assert.equal(
    formatTurnIdentityWithThinking({
      model: "",
      thinking: "high",
      usage: null,
    }),
    "",
  );
  assert.equal(
    formatTurnIdentityWithThinking({
      model: ["customendpoint", "test-vendor/model-x"].join("/"),
      thinking: "high",
      usage: { model: ["customendpoint", "test-vendor/model-x"].join("/") } as any,
    }),
    "model-x (high)",
  );
  assert.deepEqual(
    resolveTurnModelMismatch({
      requestedModel: ["customendpoint", "test-vendor/model-pro"].join("/"),
      model: "mai-code-2",
      usage: {
        model: "mai-code-2",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        credits: 1,
        sessionCredits: 1,
        cost: 1,
        durationMs: 1,
      },
    }),
    {
      requestedModel: ["customendpoint", "test-vendor/model-pro"].join("/"),
      actualModel: "mai-code-2",
    },
  );
  assert.equal(
    resolveTurnModelMismatch({
      requestedModel: ["customendpoint", "test-vendor/model-pro"].join("/"),
      model: "test-vendor/model-pro",
      usage: {
        model: "test-vendor/model-pro",
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        credits: null,
        sessionCredits: null,
        cost: null,
        durationMs: null,
      },
    }),
    null,
    "customendpoint prefix normalization must not create a false mismatch",
  );
  assert.equal(
    resolveTurnModelMismatch({
      requestedModel: "auto",
      model: "mai-code-2",
      usage: null,
    }),
    null,
    "Auto routing to a concrete host model is intentional",
  );
  assert.equal(
    formatTurnIdentityLine({
      requestedModel: ["customendpoint", "test-vendor/model-pro"].join("/"),
      model: "mai-code-2",
      thinking: null,
      thinkingSource: "host_unexposed",
      usage: {
        model: "mai-code-2",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        credits: 1,
        sessionCredits: 1,
        cost: 1,
        durationMs: 1,
      },
    }),
    "mai-code-2",
  );
  assert.equal(
    formatTurnUsageLine({
      model: "claude-opus-4.6",
      inputTokens: 2000,
      outputTokens: 400,
      cacheReadTokens: 1600,
      credits: 1.5,
      sessionCredits: 1.5,
      cost: null,
      durationMs: 3200,
      modelCallCount: 3,
    }),
    "1.5 credits · 入 2.00k / 出 400 · 缓存80% · 调用×3 · 3.2s",
  );
  assert.equal(
    formatTurnUsageLine({
      model: "m",
      inputTokens: 5000,
      outputTokens: 10,
      cacheReadTokens: 1,
      credits: 0.01,
      sessionCredits: null,
      cost: null,
      durationMs: 100,
    }),
    "0.01 credits · 入 5.00k / 出 10 · 缓存<1%",
  );
  assert.equal(
    formatTurnUsageLine(
      {
        model: "m",
        inputTokens: 5,
        outputTokens: 1,
        cacheReadTokens: null,
        credits: 0,
        sessionCredits: null,
        cost: null,
        durationMs: 2500,
      },
      { includeDuration: false },
    ),
    "0 credits · 入 5 / 出 1",
  );
  assert.equal(
    formatTurnUsageLine(
      {
        model: "m",
        inputTokens: 2000,
        outputTokens: 400,
        cacheReadTokens: 1600,
        credits: 1.5,
        sessionCredits: 1.5,
        cost: null,
        durationMs: 3200,
        modelCallCount: 3,
      },
      { includeDuration: false, includeTokenCounts: false },
    ),
    "1.5 credits · 缓存80% · 调用×3",
  );

  const runtimeUsage = {
    model: "mai-code-2",
    inputTokens: 100,
    outputTokens: 65,
    cacheReadTokens: 0,
    credits: 1,
    sessionCredits: 1,
    cost: null,
    durationMs: 1000,
    outputTokensPerSecond: 65,
  };
  const runningTurn = {
    state: "running",
    startedAt: "2026-12-15T00:00:00.000Z",
    completedAt: null,
    usage: runtimeUsage,
  };
  assert.equal(formatElapsedClock(499), "8m 19s");
  assert.equal(formatElapsedClock(3605), "1h 0m 5s");
  assert.equal(formatOutputTokenRate(runtimeUsage), "65 tk/s");
  assert.match(formatTurnUsageLine(runtimeUsage), /65 tk\/s/);
  assert.equal(
    formatTurnRuntimeStatus(runningTurn, {
      nowMs: Date.parse("2026-12-15T00:08:19.000Z"),
    }),
    "Working 8m 19s · 最近调用 65 tk/s",
  );
  assert.equal(
    formatTurnRuntimeStatus(
      {
        ...runningTurn,
        usage: {
          ...runtimeUsage,
          outputTokensPerSecond: null,
        },
      },
      { nowMs: Date.parse("2026-12-15T00:08:19.000Z") },
    ),
    "Working 8m 19s · tk/s 待调用完成",
    "missing host throughput must be explicit instead of inferred from text or elapsed time",
  );
  assert.equal(
    formatOutputTokenRate({ ...runtimeUsage, outputTokensPerSecond: 0.05 }),
    "0.1 tk/s",
    "display rounding must match VS Code's one-decimal minimum",
  );
  assert.equal(
    formatTurnRuntimeStatus(runningTurn, {
      nowMs: Date.parse("2026-12-15T00:08:19.000Z"),
      kind: "tool",
    }),
    "工具运行中 8m 19s",
  );
  assert.equal(
    formatTurnRuntimeStatus(runningTurn, {
      nowMs: Date.parse("2026-12-15T00:08:19.000Z"),
      kind: "input",
    }),
    "等待输入",
    "AHP exposes no input-wait start, so never include ambiguous wait time",
  );
  assert.equal(
    formatTurnRuntimeStatus(runningTurn, {
      nowMs: Date.parse("2026-12-15T00:08:19.000Z"),
      kind: "background",
    }),
    "后台运行中 8m 19s",
  );
  assert.equal(
    formatTurnRuntimeStatus(runningTurn, {
      nowMs: Date.parse("2026-12-15T00:08:19.000Z"),
      kind: "disconnected",
    }),
    "实时进度已暂停 8m 19s",
  );
  assert.equal(
    formatTurnRuntimeStatus({ ...runningTurn, state: "complete" }, {
      nowMs: Date.parse("2026-12-15T00:10:00.000Z"),
    }),
    "",
    "completed turns must stop their live Working timer",
  );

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

test("shared/file-links parses file:// URLs, Windows/POSIX/relative/home paths, line ranges, spaces/Unicode, and rejects unsafe schemes or non-file tokens", () => {
  // 1. Windows file:// URL with percent-encoded drive colon, spaces, Chinese characters, and #L range
  const winFileUrl = parseFileLinkTarget(
    "file:///c%3A/My%20Docs/%E7%AC%94%E8%AE%B0%20%E6%96%87%E6%A1%A3.md#L12-L24",
    { explicitLink: true },
  );
  assert.ok(winFileUrl);
  assert.equal(winFileUrl.path.toLowerCase(), "c:\\my docs\\笔记 文档.md");
  assert.equal(winFileUrl.lineStart, 12);
  assert.equal(winFileUrl.lineEnd, 24);

  // 2. file://localhost POSIX path with :line:col suffix
  const posixUrl = parseFileLinkTarget("file://localhost/tmp/workspace/app.ts:42:8", { explicitLink: true });
  assert.ok(posixUrl);
  assert.equal(posixUrl.path, "/tmp/workspace/app.ts");
  assert.equal(posixUrl.lineStart, 42);
  assert.equal(posixUrl.lineEnd, null);

  // 3. Windows backslash path with (line) suffix
  const winBackslash = parseFileLinkTarget("C:\\Work\\repo\\src\\main.tsx(55)", { explicitLink: true });
  assert.ok(winBackslash);
  assert.equal(winBackslash.path, "C:\\Work\\repo\\src\\main.tsx");
  assert.equal(winBackslash.lineStart, 55);

  // 4. Relative path with :start-end and home-relative path
  const relPath = parseFileLinkTarget("docs/ARCHITECTURE.md:10-25", { explicitLink: true });
  assert.ok(relPath);
  assert.equal(relPath.path, "docs/ARCHITECTURE.md");
  assert.equal(relPath.lineStart, 10);
  assert.equal(relPath.lineEnd, 25);

  const homePath = parseFileLinkTarget("~/notes/todo.md#L5", { explicitLink: true });
  assert.ok(homePath);
  assert.equal(homePath.path, "~/notes/todo.md");
  assert.equal(homePath.lineStart, 5);

  // 5. Reject unsafe schemes, external http(s), versions, and bare domains
  for (const bad of [
    "javascript:alert(1)",
    "java&#x73;cript:alert(1)",
    "java&#115;cript:alert(1)",
    "javascript&colon;alert(1)",
    "javascript\\:alert(1)/a.md",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "&#x6a;avascript:alert(1)",
    "mailto:user@example.com",
    "https://github.com/MusingZone/paseo-vscode-chat-bridge/blob/main/README.md",
    "http://localhost:3000/index.html",
    "/",
    "C:/",
    "~",
    "../..",
  ]) {
    assert.equal(parseFileLinkTarget(bad, { explicitLink: true }), null, `must reject non-local target: ${bad}`);
  }
  for (const nonFile of ["v0.2.1", "1.2.3", "github.com", "example.net"]) {
    assert.equal(parseFileLinkTarget(nonFile, { explicitLink: false }), null, `bare token should not match: ${nonFile}`);
  }

  // 6. Linear O(n) latency & Hermes stack safety on adversarial slash / HR / bare-path inputs
  const t0 = performance.now();
  const slashRun = "/".repeat(50_000) + "a";
  const parsedSlash = parseFileLinkTarget(slashRun, { explicitLink: false });
  assert.ok(parsedSlash === null || parsedSlash.path.endsWith("a"));
  const longHr = splitMarkdownIntoInteractiveBlocks("- ".repeat(5000));
  assert.ok(longHr.blocks.length >= 1);
  const manyBare = splitMarkdownIntoInteractiveBlocks("file:///tmp/a.md ".repeat(2000));
  assert.ok(manyBare.fileRefs.length === 1);
  assert.ok(performance.now() - t0 < 1000, `file-links parser took too long: ${performance.now() - t0}ms`);
});

test("splitMarkdownIntoInteractiveBlocks extracts code blocks, inline/reference/bare file links, table chips, and neutralizes unsafe links", () => {
  const md = [
    "请检查 [ARCHITECTURE.md](docs/ARCHITECTURE.md#L10-L25) 以及 `server/file-preview.ts:42`。",
    "同时参考 [指南][g1] 和 [官网](https://paseo.sh) 与 [危险](javascript:alert(1))。",
    "",
    "| 文件 | 说明 |",
    "| --- | --- |",
    "| [README.md](file:///C:/repo/README.md#L3) | 项目说明 |",
    "",
    "```ts",
    "const ignoredInFence = 'docs/should-not-become-chip.md';",
    "```",
    "",
    "[g1]: file:///C:/repo/notes/%E6%8C%87%E5%8D%97.md#L8",
  ].join("\n");

  const split = splitMarkdownIntoInteractiveBlocks(md);
  assert.equal(split.hasCodeBlocks, true);
  assert.equal(split.hasInteractiveInlineLinks, true);

  // Code block extracted cleanly with language and verbatim body
  const codeBlock = split.blocks.find((b) => b.kind === "code");
  assert.ok(codeBlock && codeBlock.kind === "code");
  assert.equal(codeBlock.language, "ts");
  assert.match(codeBlock.code, /ignoredInFence/);

  // Table block preserved as markdown for native GFM rendering, AND its file ref captured in fileRefs
  const tableMdBlock = split.blocks.find((b) => b.kind === "markdown" && b.markdown.includes("| 文件 | 说明 |"));
  assert.ok(tableMdBlock, "GFM table must remain a host Markdown block");

  // Deduplicated fileRefs contains inline link, inline code path, reference link, table link, and EXCLUDES code fence!
  const paths = split.fileRefs.map((r) => r.path);
  assert.ok(paths.includes("docs/ARCHITECTURE.md"));
  assert.ok(paths.includes("server/file-preview.ts"));
  assert.ok(paths.includes("C:\\repo\\notes\\指南.md"));
  assert.ok(paths.includes("C:\\repo\\README.md"));
  assert.ok(!paths.some((p) => p.includes("should-not-become-chip")));

  // Rich segments preserve external https link and neutralize javascript: link
  const richSegs = split.blocks
    .filter((b) => b.kind === "rich")
    .flatMap((b) => b.lines.flatMap((l) => l.segments));
  assert.ok(richSegs.some((s) => s.kind === "external-link" && s.url === "https://paseo.sh"));
  assert.ok(richSegs.some((s) => s.kind === "file-link" && s.ref.path === "docs/ARCHITECTURE.md"));
  assert.ok(
    !richSegs.some((s) => s.kind === "external-link" && s.url.toLowerCase().includes("javascript:")),
    "unsafe javascript: link must never become clickable external-link",
  );

  // extractFileLinksFromMarkdown matches split.fileRefs without code fence leakage
  const extracted = extractFileLinksFromMarkdown(md);
  assert.equal(extracted.length, split.fileRefs.length);

  const unsupported = [
    "_italic_ and __bold__",
    "<https://paseo.sh>",
    "[shortcut-reference]",
    "",
    "- [x] completed task",
    "",
    "[shortcut-reference]: https://paseo.sh/docs",
  ].join("\n");
  const hostFallback = splitMarkdownIntoInteractiveBlocks(unsupported);
  assert.equal(
    hostFallback.blocks.every((block) => block.kind === "markdown"),
    true,
    "unsupported CommonMark/GFM constructs must stay with the sanitized host renderer",
  );

  // inferToolCallFileTarget + summarizeToolCallsZh + formatFileSizeShort
  const explicitTarget = inferToolCallFileTarget({
    name: "read_file",
    arg: "docs/ARCHITECTURE.md",
    filePath: "docs/ARCHITECTURE.md",
    lineStart: 10,
    lineEnd: 20,
  });

  assert.ok(explicitTarget);
  assert.equal(explicitTarget.path, "docs/ARCHITECTURE.md");
  assert.equal(explicitTarget.lineStart, 10);
  assert.equal(explicitTarget.lineEnd, 20);

  const fallbackTarget = inferToolCallFileTarget({
    name: "edit_file",
    arg: "server/file-preview.ts:55",
  });
  assert.ok(fallbackTarget);
  assert.equal(fallbackTarget.path, "server/file-preview.ts");
  assert.equal(fallbackTarget.lineStart, 55);

  assert.equal(
    inferToolCallFileTarget({
      name: "run_in_terminal",
      arg: "npm test",
    }),
    null,
  );

  assert.equal(
    summarizeToolCallsZh([
      { name: "read_file" },
      { name: "view_file" },
      { name: "replace_string_in_file" },
      { name: "run_in_terminal" },
      { name: "grep_search" },
    ]),
    "读取 2 · 编辑 1 · 命令 1 · 搜索 1",
  );
  assert.equal(formatFileSizeShort(512), "512 B");
  assert.equal(formatFileSizeShort(2048), "2.0 KB");
  assert.equal(formatFileSizeShort(2 * 1024 * 1024), "2.00 MB");
});

test("splitMarkdownIntoInteractiveBlocks coalesces adjacent plain paragraphs for cross-paragraph native selection", () => {
  const split = splitMarkdownIntoInteractiveBlocks(
    [
      "## 标题也在同一选区",
      "",
      "第一段可以自由选择。",
      "",
      "- 列表段不能切断。",
      "> 引用段不能切断。",
      "",
      "第三段同样连续。",
    ].join("\n"),
  );
  const rich = split.blocks.filter((block) => block.kind === "rich");
  assert.equal(rich.length, 1);
  assert.deepEqual(
    rich[0]?.kind === "rich"
      ? rich[0].lines.map((line) =>
          line.kind === "blank"
            ? ""
            : line.segments
                .map((segment) =>
                  segment.kind === "external-link" || segment.kind === "file-link"
                    ? segment.label
                    : segment.text,
                )
                .join(""),
        )
      : [],
    [
      "标题也在同一选区",
      "",
      "第一段可以自由选择。",
      "",
      "列表段不能切断。",
      "引用段不能切断。",
      "",
      "第三段同样连续。",
    ],
  );

  const interrupted = splitMarkdownIntoInteractiveBlocks(
    ["普通第一段", "", "含 [链接](https://paseo.sh) 的段落", "", "普通第二段"].join("\n"),
  );
  assert.ok(
    interrupted.blocks.filter((block) => block.kind === "rich").length >= 2,
    "interactive link paragraphs must remain their own tappable boundary",
  );
});

test("shared/file-links Fix Round 1: unencoded-space file:// links, slash commands, bare file:// roots, image alt escape neutralization, and bold/strike/italic file mentions", () => {
  // 1. Unencoded spaces in file:// links (e.g. cloud-sync paths with spaces & hyphens & Program Files (x86)) and reference definitions
  const mdSpaces = [
    "请看 [JOURNAL.md](file:///C:/Work/Cloud Sync - Corp/Documents/repo/JOURNAL.md#L10-L20) 与 [App](file:///C:/Program Files (x86)/Tool/readme.md)。",
    "以及引用 [指南][od1]。",
    "",
    "[od1]: file:///C:/Work/Cloud Sync - Corp/Documents/repo/GUIDE.md#L5",
  ].join("\n");
  const splitSpaces = splitMarkdownIntoInteractiveBlocks(mdSpaces);
  assert.equal(splitSpaces.fileRefs.length, 3);
  assert.equal(
    splitSpaces.fileRefs[0].path,
    "C:\\Work\\Cloud Sync - Corp\\Documents\\repo\\JOURNAL.md",
  );
  assert.equal(splitSpaces.fileRefs[0].lineStart, 10);
  assert.equal(splitSpaces.fileRefs[0].lineEnd, 20);
  assert.equal(splitSpaces.fileRefs[1].path, "C:\\Program Files (x86)\\Tool\\readme.md");
  assert.equal(
    splitSpaces.fileRefs[2].path,
    "C:\\Work\\Cloud Sync - Corp\\Documents\\repo\\GUIDE.md",
  );
  assert.equal(splitSpaces.fileRefs[2].lineStart, 5);
  const spaceRichSegs = splitSpaces.blocks
    .filter((b) => b.kind === "rich")
    .flatMap((b) => b.lines.flatMap((l) => l.segments));
  assert.ok(
    !spaceRichSegs.some((s) => s.kind === "text" && (s.text.includes("[JOURNAL.md](") || s.text.includes("Cloud Sync - Corp"))),
    "must not leave raw broken markdown link syntax around unencoded spaces",
  );
  assert.ok(
    spaceRichSegs.some((s) => s.kind === "file-link" && s.label === "JOURNAL.md"),
    "file link label must stay JOURNAL.md (not truncated prefix)",
  );

  // 2. Slash commands, directory mentions, and bare file:// roots MUST NOT become file links
  for (const bareRoot of ["file:///", "file:///C:/", "file:///C:", "file://localhost/", "file://localhost/C:/", "/plan"]) {
    assert.equal(parseFileLinkTarget(bareRoot, { explicitLink: true }), null, `explicit link must reject: ${bareRoot}`);
  }
  const slashAndDirs = [
    "命令：`/plan`、`/goal`、`/switch-workspace`、`/name args`、`/open README.md`。",
    "目录：`~/Documents`、`~/.copilot`、`C:\\Work\\Cloud Sync - Corp`、`/etc/nginx`。",
    "保留合法文件：`~/notes/todo.md` 与 `C:\\Work\\Cloud Sync - Corp\\repo\\JOURNAL.md`。",
  ].join("\n");
  const splitCmds = splitMarkdownIntoInteractiveBlocks(slashAndDirs);
  assert.deepEqual(
    splitCmds.fileRefs.map((r) => r.path),
    ["~/notes/todo.md", "C:\\Work\\Cloud Sync - Corp\\repo\\JOURNAL.md"],
  );

  // 3. Escaped `\]`, nested `[...]`, inline code `]`, and nested images MUST remain fully neutralized (zero fileRefs leak)
  const hostileImages = [
    "图1：![diagram \\] v1](file:///C:/Work/Cloud Sync - Corp/img-leaked.txt)",
    "图2：![outer [inner] alt](file:///C:/repo/nested-leaked.txt)",
    "图3：![`]` code](file:///C:/repo/code-alt-leaked.txt)",
    "图4：![outer ![inner](file:///C:/repo/a-leaked.txt)](file:///C:/repo/b-leaked.txt)",
    "图5：![refImg][imgref]",
    "",
    "[imgref]: file:///C:/repo/ref-leaked.txt",
  ].join("\n");
  const splitImages = splitMarkdownIntoInteractiveBlocks(hostileImages);
  assert.deepEqual(splitImages.fileRefs, [], "images with escaped/nested alt text must NEVER leak into fileRefs");
  assert.equal(extractFileLinksFromMarkdown(hostileImages).length, 0);

  // 4. Bold `**...**`, strike `~~...~~`, and italic `*...*` wrapping file links & inline code never leak literal delimiters
  const formattedMd = [
    "- **`server/file-preview.ts`**: handles scope checks",
    "- **[JOURNAL.md](./JOURNAL.md)**: updated with verification",
    "- **Modified `shared/file-links.ts` and `foo()`**: done",
    "- ~~`old-file.ts`~~ replaced by *[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)*",
  ].join("\n");
  const splitFmt = splitMarkdownIntoInteractiveBlocks(formattedMd);
  const fmtSegs = splitFmt.blocks
    .filter((b) => b.kind === "rich")
    .flatMap((b) => b.lines.flatMap((l) => l.segments));
  assert.ok(
    !fmtSegs.some((s) => s.kind === "text" && (s.text.includes("**") || s.text.includes("~~"))),
    `literal markdown delimiters leaked: ${JSON.stringify(fmtSegs)}`,
  );
  assert.ok(
    fmtSegs.some((s) => s.kind === "file-link" && s.ref.path === "server/file-preview.ts" && s.bold === true),
    "bold inline-code file link must carry bold: true",
  );
  assert.ok(
    fmtSegs.some((s) => s.kind === "file-link" && s.ref.path === "./JOURNAL.md" && s.bold === true),
    "bold markdown file link must carry bold: true",
  );
  assert.ok(
    fmtSegs.some((s) => s.kind === "code" && s.text === "foo()" && s.bold === true),
    "bold non-file inline code must carry bold: true",
  );
  assert.ok(
    fmtSegs.some((s) => s.kind === "file-link" && s.ref.path === "old-file.ts" && s.strike === true),
    "strikethrough file link must carry strike: true",
  );
  assert.ok(
    fmtSegs.some((s) => s.kind === "file-link" && s.ref.path === "docs/ARCHITECTURE.md" && s.italic === true),
    "italic file link must carry italic: true",
  );

  // 5. Worst-case linear O(n) latency on unclosed bold/parens/brackets
  const t0 = performance.now();
  const adversarial = "**a ".repeat(4000) + "[b](file:///x ".repeat(2000) + "![c \\] ".repeat(2000);
  const resAdv = splitMarkdownIntoInteractiveBlocks(adversarial);
  assert.ok(resAdv.blocks.length >= 1);
  assert.ok(performance.now() - t0 < 1000, `adversarial inline parse too slow: ${performance.now() - t0}ms`);
});

test("shared/file-links Finding #2 regression: pushPlain and inline parsers scale linearly up to ~1 MiB on adversarial file://, Windows-drive, and unclosed-angle inputs", () => {
  // Warm up JIT once on small inputs before measuring scaling
  splitMarkdownIntoInteractiveBlocks("file:///a ".repeat(500));
  splitMarkdownIntoInteractiveBlocks("C:\\folder ".repeat(500));
  splitMarkdownIntoInteractiveBlocks("file:///C:/work/a.ts ".repeat(200));
  splitMarkdownIntoInteractiveBlocks("C:\\work\\a.ts ".repeat(200));
  parsePromptFileLinkSegments("file:///a ".repeat(500));

  const measureMs = (fn: () => void): number => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };

  // Both verifier-reported adversarial inputs at 20 KB, 80 KB, 200 KB, and ~1 MiB (<= 1_048_576 chars)
  const cases: Array<{ name: string; build: (bytes: number) => string; expectRefs: number }> = [
    {
      name: "repeated bare file:///a",
      build: (bytes) => "file:///a ".repeat(Math.floor(bytes / 10)),
      expectRefs: 0,
    },
    {
      name: "repeated bare C:\\folder",
      build: (bytes) => "C:\\folder ".repeat(Math.floor(bytes / 10)),
      expectRefs: 0,
    },
    {
      name: "repeated valid file:///C:/work/a.ts",
      build: (bytes) => "file:///C:/work/a.ts ".repeat(Math.floor(bytes / 21)),
      expectRefs: 1,
    },
    {
      name: "repeated valid C:\\work\\a.ts",
      build: (bytes) => "C:\\work\\a.ts ".repeat(Math.floor(bytes / 13)),
      expectRefs: 1,
    },
    {
      name: "repeated unclosed angle-bracket link dest",
      build: (bytes) => "[a](<x ".repeat(Math.floor((bytes - 1) / 7)) + ")",
      expectRefs: 0,
    },
    {
      name: "repeated angle-bracket link dest with trailing >x)",
      build: (bytes) => "[a](<x ".repeat(Math.floor((bytes - 3) / 7)) + ">x)",
      expectRefs: 0,
    },
    {
      name: "deeply nested ![...] image openers",
      build: (bytes) => {
        const k = Math.floor((bytes - 1) / 3);
        return "![".repeat(k) + "a" + "]".repeat(k);
      },
      expectRefs: 0,
    },
    {
      name: "deeply nested [...][] collapsed ref openers with ref def",
      build: (bytes) => {
        const k = Math.floor((bytes - 20) / 4);
        return "[r]: docs/a.md\n" + "[".repeat(k) + "a" + "][]".repeat(k);
      },
      expectRefs: 0,
    },
  ];

  for (const c of cases) {
    const t20 = measureMs(() => {
      const r = splitMarkdownIntoInteractiveBlocks(c.build(20_000));
      assert.equal(r.fileRefs.length, c.expectRefs);
    });
    const t200 = measureMs(() => {
      const r = splitMarkdownIntoInteractiveBlocks(c.build(200_000));
      assert.equal(r.fileRefs.length, c.expectRefs);
    });
    const t1m = measureMs(() => {
      const r = splitMarkdownIntoInteractiveBlocks(c.build(1_000_000));
      assert.equal(r.fileRefs.length, c.expectRefs);
    });
    // Quadratic scaling on 10x input (20 KB -> 200 KB) grows ~100x (~4.3s on 200 KB / ~107s on 1 MiB);
    // linear scaling grows ~10x. Use generous machine-independent bounds (ratio < 45 and 1 MiB < 4000ms).
    const ratio10x = t200 / Math.max(t20, 1);
    assert.ok(
      t1m < 4000,
      `${c.name} ~1 MiB exceeded linear safety ceiling: ${t1m.toFixed(1)}ms (20KB=${t20.toFixed(1)}ms, 200KB=${t200.toFixed(1)}ms)`,
    );
    assert.ok(
      ratio10x < 45 || t200 < 80,
      `${c.name} showed superlinear 10x growth: ratio=${ratio10x.toFixed(1)}x (20KB=${t20.toFixed(1)}ms, 200KB=${t200.toFixed(1)}ms)`,
    );
  }

  // Trailing-dot adversarial bare URL must also stay O(n)
  const dotInput = "file:///C:/work/a.ts" + ".".repeat(200_000);
  const tDots = measureMs(() => {
    const r = splitMarkdownIntoInteractiveBlocks(dotInput);
    assert.equal(r.fileRefs.length, 1);
    assert.equal(r.fileRefs[0].path, "C:\\work\\a.ts");
  });
  assert.ok(tDots < 2000, `trailing punctuation scan too slow: ${tDots.toFixed(1)}ms`);

  // User prompt parser must also stay linear on ~1 MiB repeated paths, nested parens,
  // repeated angle-bracket links with trailing `>x)`, and repeated unmatched `)`
  const promptCases: Array<{ name: string; build: (bytes: number) => string }> = [
    {
      name: "prompt repeated C:\\folder",
      build: (bytes) => "C:\\folder ".repeat(Math.floor(bytes / 10)),
    },
    {
      name: "prompt balanced nested parens",
      build: (bytes) => {
        const k = Math.floor((bytes - 1) / 2);
        return "(".repeat(k) + "a" + ")".repeat(k);
      },
    },
    {
      name: "prompt repeated [a](<x ... >x)",
      build: (bytes) => "[a](<x ".repeat(Math.floor((bytes - 3) / 7)) + ">x)",
    },
    {
      name: "prompt repeated unmatched )",
      build: (bytes) => "1) ".repeat(Math.floor(bytes / 3)),
    },
  ];
  for (const pc of promptCases) {
    const t20 = measureMs(() => {
      const r = parsePromptFileLinkSegments(pc.build(20_000));
      assert.equal(r.hasFileLink, false);
      assert.equal(r.fileRefs.length, 0);
    });
    const t200 = measureMs(() => {
      const r = parsePromptFileLinkSegments(pc.build(200_000));
      assert.equal(r.hasFileLink, false);
      assert.equal(r.fileRefs.length, 0);
    });
    const t1m = measureMs(() => {
      const r = parsePromptFileLinkSegments(pc.build(1_000_000));
      assert.equal(r.hasFileLink, false);
      assert.equal(r.fileRefs.length, 0);
    });
    const ratio10x = t200 / Math.max(t20, 1);
    assert.ok(
      t1m < 4000,
      `${pc.name} ~1 MiB exceeded linear safety ceiling: ${t1m.toFixed(1)}ms (20KB=${t20.toFixed(1)}ms, 200KB=${t200.toFixed(1)}ms)`,
    );
    assert.ok(
      ratio10x < 45 || t200 < 80,
      `${pc.name} showed superlinear 10x growth: ratio=${ratio10x.toFixed(1)}x (20KB=${t20.toFixed(1)}ms, 200KB=${t200.toFixed(1)}ms)`,
    );
  }
});

test("shared/file-links Finding #3 regression: parsePromptFileLinkSegments supports diverse path formats while preserving text and rejecting unsafe/invalid links", () => {
  const prompt = [
    "请检查 `server/file-preview.ts#L10-L25`（引用到追问格式）与 [指南](docs/guide.md#L5-L12)。",
    "同时看 file:///C:/Work/repo/README.md#L3、C:\\Work\\repo\\src\\main.tsx(55)、/tmp/work/project/app.ts:42、~/notes/todo.md#L8 和 docs/ARCHITECTURE.md#L1-L20。",
    "中文紧邻路径：请看./client/chat-detail.tsx，以及 文档/说明.md。",
    "不要误判：https://github.com/MusingZone/paseo-vscode-chat-bridge/blob/main/README.md、[xss](javascript:alert(1))、[ent](java&#x73;cript:alert(1))、data:text/html,hi、vbscript:x、![图](file:///C:/Work/repo/img-leaked.txt)、`/plan`、/goal、~/Documents、C:\\Work\\folder、Node.js、v0.2.1、server/truncated.ts…。",
    "```ts",
    "const fenced = 'server/inside-fence-ignored.ts';",
    "```",
  ].join("\n");

  const parsed = parsePromptFileLinkSegments(prompt);
  assert.equal(parsed.hasFileLink, true);
  const paths = parsed.fileRefs.map((r) => r.path);
  assert.deepEqual(paths, [
    "server/file-preview.ts",
    "docs/guide.md",
    "C:\\Work\\repo\\README.md",
    "C:\\Work\\repo\\src\\main.tsx",
    "/tmp/work/project/app.ts",
    "~/notes/todo.md",
    "docs/ARCHITECTURE.md",
    "./client/chat-detail.tsx",
    "文档/说明.md",
  ]);
  assert.equal(parsed.fileRefs[0].lineStart, 10);
  assert.equal(parsed.fileRefs[0].lineEnd, 25);
  assert.equal(parsed.fileRefs[1].lineStart, 5);
  assert.equal(parsed.fileRefs[1].lineEnd, 12);
  assert.equal(parsed.fileRefs[2].lineStart, 3);
  assert.equal(parsed.fileRefs[3].lineStart, 55);
  assert.equal(parsed.fileRefs[4].lineStart, 42);
  assert.equal(parsed.fileRefs[5].lineStart, 8);
  assert.equal(parsed.fileRefs[6].lineStart, 1);
  assert.equal(parsed.fileRefs[6].lineEnd, 20);

  // Verify unsafe/invalid/fenced/image/HTTP targets are NEVER in fileRefs or file-link segments
  const linkSegs = parsed.segments.filter((s) => s.kind === "file-link");
  for (const forbidden of [
    "javascript:",
    "data:",
    "vbscript:",
    "github.com",
    "img-leaked",
    "/plan",
    "/goal",
    "Documents",
    "folder",
    "Node.js",
    "v0.2.1",
    "truncated",
    "inside-fence-ignored",
  ]) {
    assert.ok(
      !paths.some((p) => p.includes(forbidden)),
      `forbidden target leaked into prompt fileRefs: ${forbidden}`,
    );
    assert.ok(
      !linkSegs.some((s) => s.ref.path.includes(forbidden) || s.text.includes(forbidden)),
      `forbidden target became clickable in prompt segments: ${forbidden}`,
    );
  }

  // Newlines and fenced code block text remain intact in reconstructed output
  const rendered = parsed.segments.map((s) => s.text).join("");
  assert.ok(rendered.includes("const fenced = 'server/inside-fence-ignored.ts';"));
  assert.ok(rendered.includes("xss"));
  assert.ok(!rendered.includes("javascript:alert(1)"));
  assert.equal(extractPromptFileLinks(prompt).length, parsed.fileRefs.length);
});

test("shared/file-links Round-1 acceptance regressions: unmatched ')' never hangs, non-file [...](...) spans stay verbatim, and valid <...> links still work", () => {
  // 1. Unmatched ASCII `)` in user prompts must never hang and must preserve exact text + parse neighboring file links
  for (const plain of ["1) hi", "a) item", ":)", "))))", "1) first\n2) second"]) {
    const r = parsePromptFileLinkSegments(plain);
    assert.equal(r.hasFileLink, false, `no file link expected for ${plain}`);
    assert.equal(r.segments.map((s) => s.text).join(""), plain);
    assert.deepEqual(extractPromptFileLinks(plain), []);
  }
  const numberedPrompt = "1) Check src/app.ts and 2) (docs/guide.md(55)) :)";
  const numberedParsed = parsePromptFileLinkSegments(numberedPrompt);
  assert.equal(numberedParsed.hasFileLink, true);
  assert.deepEqual(
    numberedParsed.fileRefs.map((r) => ({ path: r.path, lineStart: r.lineStart })),
    [
      { path: "src/app.ts", lineStart: null },
      { path: "docs/guide.md", lineStart: 55 },
    ],
  );
  assert.equal(numberedParsed.segments.map((s) => s.text).join(""), numberedPrompt);

  // 2. Code expressions & non-file Markdown links in user prompts with file links stay 100% verbatim
  const codeExprPrompt = "Why does handlers[idx](event) crash in src/app.ts?";
  const codeExprParsed = parsePromptFileLinkSegments(codeExprPrompt);
  assert.equal(codeExprParsed.hasFileLink, true);
  assert.deepEqual(codeExprParsed.fileRefs.map((r) => r.path), ["src/app.ts"]);
  assert.equal(codeExprParsed.segments.map((s) => s.text).join(""), codeExprPrompt);

  const memberExprPrompt = "Why does handlers[idx](event.target) crash in src/app.ts?";
  const memberExprParsed = parsePromptFileLinkSegments(memberExprPrompt);
  assert.equal(memberExprParsed.hasFileLink, true);
  assert.deepEqual(memberExprParsed.fileRefs.map((r) => r.path), ["src/app.ts"]);
  assert.equal(memberExprParsed.segments.map((s) => s.text).join(""), memberExprPrompt);

  const quotedArgPrompt = 'Call handlers[idx]("src/app.ts") now';
  const quotedArgParsed = parsePromptFileLinkSegments(quotedArgPrompt);
  assert.equal(quotedArgParsed.hasFileLink, true);
  assert.deepEqual(quotedArgParsed.fileRefs.map((r) => r.path), ["src/app.ts"]);
  assert.equal(quotedArgParsed.segments.map((s) => s.text).join(""), quotedArgPrompt);

  const extLinkPrompt = [
    "Check [Portal](https://portal.example.com/app/README.md), [Docs][ext], [raw](token), [top](#sec), and src/app.ts.",
    "",
    "[ext]: https://docs.example.com/guide",
  ].join("\n");
  const extLinkParsed = parsePromptFileLinkSegments(extLinkPrompt);
  assert.equal(extLinkParsed.hasFileLink, true);
  assert.deepEqual(extLinkParsed.fileRefs.map((r) => r.path), ["src/app.ts"]);
  assert.equal(extLinkParsed.segments.map((s) => s.text).join(""), extLinkPrompt);

  // 3. Unsafe schemes inside prompts with file links are still neutralized
  const unsafePrompt = "Compare [xss](javascript:alert(1)), [ent](java&#x73;cript:alert(1)), and src/app.ts";
  const unsafeParsed = parsePromptFileLinkSegments(unsafePrompt);
  assert.deepEqual(unsafeParsed.fileRefs.map((r) => r.path), ["src/app.ts"]);
  const unsafeRendered = unsafeParsed.segments.map((s) => s.text).join("");
  assert.ok(unsafeRendered.includes("xss") && unsafeRendered.includes("ent"));
  assert.ok(!unsafeRendered.includes("javascript:") && !unsafeRendered.includes("&#x73;"));

  // 4. Valid angle-bracketed file links still parse cleanly in both Markdown and user prompts
  const angleMd = "Open [My Doc](<C:/Work/My Guide.md#L12>) please.";
  const angleMdRes = splitMarkdownIntoInteractiveBlocks(angleMd);
  assert.equal(angleMdRes.fileRefs.length, 1);
  assert.equal(angleMdRes.fileRefs[0].path, "C:/Work/My Guide.md");
  assert.equal(angleMdRes.fileRefs[0].lineStart, 12);
  const anglePromptRes = parsePromptFileLinkSegments(angleMd);
  assert.equal(anglePromptRes.fileRefs.length, 1);
  assert.equal(anglePromptRes.fileRefs[0].path, "C:/Work/My Guide.md");
  assert.equal(anglePromptRes.fileRefs[0].lineStart, 12);
});
