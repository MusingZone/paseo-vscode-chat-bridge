import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  extractMarkdownTables,
  fileBasenameCrossPlatform,
  formatLineRangeBadge,
  splitMarkdownIntoInteractiveBlocks,
  type InlineRichSegment,
  type ParsedFileLinkRef,
  type RichMarkdownLine,
} from "../shared/file-links";
import { countGraphemes, hasMoreGraphemesThan, sliceGraphemes } from "../shared/formatters";
import { htmlToSafeMarkdown, looksLikeHtmlDocument } from "../shared/html-preview";
import { sanitizeMarkdownForPreview } from "../shared/markdown";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

export type MarkdownDisplayMode = "preview" | "raw";

const RAW_PREVIEW_CHAR_CAP = 262_144;

export interface MarkdownViewProps {
  markdown: string;
  mode: MarkdownDisplayMode;
  theme: PluginTheme;
  compact: boolean;
  testID?: string;
  /** Invoked when the user taps a parsed local file link, inline file mention, or quick-tap file chip. */
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  /** Optional hook notified after copying a fenced code block. */
  onCopyCode?: (code: string, language: string) => void;
  /** Whether to show deduplicated quick-tap file chips below the message (default true when onOpenFileLink is set). */
  showFileChips?: boolean;
}

function isSafeExternalHref(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return lower.startsWith("https://") || lower.startsWith("http://");
}

interface CodeBlockCardProps {
  language: string;
  code: string;
  theme: PluginTheme;
  compact: boolean;
  testID?: string;
  onCopyCode?: (code: string, language: string) => void;
}

const CodeBlockCard = memo(function CodeBlockCard({
  language,
  code,
  theme,
  compact,
  testID,
  onCopyCode,
}: CodeBlockCardProps) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const [htmlPreviewEnabled, setHtmlPreviewEnabled] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const isHtmlCode = /^(?:html?|xhtml)$/i.test(language.trim());
  const safeHtmlMarkdown = useMemo(
    () => (isHtmlCode ? sanitizeMarkdownForPreview(htmlToSafeMarkdown(code)) : ""),
    [code, isHtmlCode],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    setHtmlPreviewEnabled(false);
  }, [code, language]);

  const handleCopy = useCallback(() => {
    void copyText(code)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 1800);
        if (onCopyCode) {
          onCopyCode(code, language);
        } else {
          toast.show("已复制代码", { variant: "success", durationMs: 1600 });
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          toast.error("复制代码失败");
        }
      });
  }, [code, language, onCopyCode, toast]);

  return (
    <View
      testID={testID}
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: compact ? 10 : 12,
          paddingVertical: 4,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontFamily: MONO_FONT,
            fontSize: 11,
            fontWeight: "600",
          }}
          numberOfLines={1}
        >
          {language || "code"}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          {isHtmlCode ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={htmlPreviewEnabled ? "查看 HTML 源码" : "预览 HTML 页面"}
              accessibilityState={{ selected: htmlPreviewEnabled }}
              testID={testID ? `${testID}-html-preview` : "vsc-code-html-preview"}
              style={{
                minHeight: MIN_TOUCH_TARGET,
                paddingHorizontal: 10,
                borderRadius: 6,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              }}
              onPress={() => setHtmlPreviewEnabled((value) => !value)}
            >
              <Icon
                name={htmlPreviewEnabled ? "Code" : "Eye"}
                size={13}
                color={htmlPreviewEnabled ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  color: htmlPreviewEnabled ? theme.colors.accent : theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {htmlPreviewEnabled ? "源码" : "HTML 预览"}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? "已复制代码" : "复制代码"}
            testID={testID ? `${testID}-copy` : "vsc-code-copy"}
            style={{
              minHeight: MIN_TOUCH_TARGET,
              minWidth: MIN_TOUCH_TARGET,
              paddingHorizontal: 10,
              borderRadius: 6,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
            }}
            onPress={handleCopy}
          >
            <Icon
              name={copied ? "Check" : "Copy"}
              size={13}
              color={copied ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                color: copied ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              {copied ? "已复制" : "复制代码"}
            </Text>
          </Pressable>
        </View>
      </View>
      {htmlPreviewEnabled && safeHtmlMarkdown ? (
        <View style={{ padding: compact ? 10 : 12, gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            安全阅读预览 · 已移除脚本、样式、iframe、表单和远程图片资源
          </Text>
          <Markdown>{safeHtmlMarkdown}</Markdown>
        </View>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          nestedScrollEnabled
          contentContainerStyle={{ padding: compact ? 10 : 12 }}
        >
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontFamily: MONO_FONT,
              fontSize: compact ? 12 : 13,
              lineHeight: compact ? 18 : 20,
            }}
          >
            {code}
          </Text>
        </ScrollView>
      )}
    </View>
  );
});

interface HostMarkdownBlockProps {
  markdown: string;
  theme: PluginTheme;
  testID?: string;
}

const HostMarkdownBlock = memo(function HostMarkdownBlock({
  markdown,
  theme,
  testID,
}: HostMarkdownBlockProps) {
  const toast = useToast();
  const mountedRef = useRef(true);
  const tables = useMemo(() => extractMarkdownTables(markdown), [markdown]);
  const isTable = tables.length > 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleCopyTable = useCallback(() => {
    const copyMarkdown = isTable ? tables.join("\n\n") : markdown;
    void copyText(copyMarkdown)
      .then(() => {
        if (mountedRef.current) {
          toast.show(isTable ? "已复制表格" : "已复制内容", { variant: "success" });
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          toast.error(isTable ? "复制表格失败" : "复制内容失败");
        }
      });
  }, [isTable, markdown, tables, toast]);

  return (
    <View
      testID={testID ? `${testID}-${isTable ? "table" : "copy"}-block` : undefined}
      style={{ gap: 2 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={isTable ? "复制表格 Markdown 内容" : "复制此段 Markdown 内容"}
        testID={
          testID
            ? `${testID}-${isTable ? "table" : "block"}-copy`
            : isTable
              ? "vsc-markdown-table-copy"
              : "vsc-markdown-block-copy"
        }
        style={{
          minHeight: MIN_TOUCH_TARGET,
          alignSelf: "flex-end",
          paddingHorizontal: 10,
          borderRadius: 8,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
        }}
        onPress={handleCopyTable}
      >
        <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "600",
          }}
        >
          {isTable ? "复制表格" : "复制此段"}
        </Text>
      </Pressable>
      <Markdown>{markdown}</Markdown>
    </View>
  );
});

/**
 * Renders assistant replies and rich question/confirmation descriptions using
 * Paseo's host `<Markdown>` renderer in Preview mode (splitting out fenced code
 * blocks for per-block Copy Code and paragraphs with local file links/mentions
 * so file links are directly tappable on phone & desktop) or verbatim selectable
 * monospace source in Raw mode.
 *
 * Memoized so completed turns never re-parse or flash during live streaming.
 */
export const MarkdownView = memo(function MarkdownView({
  markdown,
  mode,
  theme,
  compact,
  testID,
  onOpenFileLink,
  onCopyCode,
  showFileChips,
}: MarkdownViewProps) {
  const toast = useToast();
  const [rawExpanded, setRawExpanded] = useState(false);
  useEffect(() => {
    setRawExpanded(false);
  }, [markdown, mode]);

  const safeHtmlDocument = useMemo(
    () =>
      mode === "preview" && looksLikeHtmlDocument(markdown)
        ? sanitizeMarkdownForPreview(htmlToSafeMarkdown(markdown))
        : null,
    [markdown, mode],
  );
  const previewMarkdown = safeHtmlDocument ?? markdown;

  const interactive = useMemo(() => {
    if (mode !== "preview" || !previewMarkdown.trim()) return null;
    if (!onOpenFileLink) {
      // Without a file-preview callback, split ONLY fenced code blocks so Copy Code works
      // while preserving 100% lossless native Markdown formatting/links around code blocks.
      return splitMarkdownIntoInteractiveBlocks(previewMarkdown, { extractCodeBlocksOnly: true });
    }
    return splitMarkdownIntoInteractiveBlocks(previewMarkdown);
  }, [previewMarkdown, mode, onOpenFileLink]);

  const handleOpenExternalUrl = useCallback(
    (url: string) => {
      if (!isSafeExternalHref(url)) return;
      void openExternalUrl(url).catch(() => {
        toast.error("无法打开外部链接");
      });
    },
    [toast],
  );

  const styles = useMemo(
    () => ({
      previewWrap: {
        flexShrink: 1,
        minWidth: 0,
        gap: 8,
      },
      rawBox: {
        flexShrink: 1,
        minWidth: 0,
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: compact ? 10 : 12,
        gap: 8,
      },
      rawText: {
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: compact ? 12 : 13,
        lineHeight: compact ? 18 : 20,
      },
      rawTruncateBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignSelf: "flex-start" as const,
        justifyContent: "center" as const,
      },
      rawTruncateText: {
        color: theme.colors.accent,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      emptyText: {
        color: theme.colors.foregroundMuted,
        fontSize: compact ? 13 : 14,
      },
      richBlock: {
        gap: 5,
      },
      richParagraph: {
        color: theme.colors.foreground,
        fontSize: compact ? 14 : 15,
        lineHeight: compact ? 21 : 22,
      },
      richQuoteBox: {
        borderLeftWidth: 3,
        borderLeftColor: theme.colors.border,
        paddingLeft: 10,
        paddingVertical: 2,
      },
      richQuoteText: {
        color: theme.colors.foregroundMuted,
        fontSize: compact ? 13 : 14,
        lineHeight: compact ? 20 : 21,
      },
      richListRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 6,
      },
      richListMarker: {
        color: theme.colors.foregroundMuted,
        fontSize: compact ? 14 : 15,
        lineHeight: compact ? 21 : 22,
        minWidth: 14,
      },
      richHr: {
        height: 1,
        backgroundColor: theme.colors.border,
        marginVertical: 4,
      },
      inlineCode: {
        fontFamily: MONO_FONT,
        fontSize: compact ? 12 : 13,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
      },
      inlineFileLink: {
        color: theme.colors.accent,
        textDecorationLine: "underline" as const,
        fontWeight: "600" as const,
      },
      inlineExternalLink: {
        color: theme.colors.accent,
        textDecorationLine: "underline" as const,
      },
      chipsWrap: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingTop: 2,
      },
      fileChip: {
        minHeight: MIN_TOUCH_TARGET,
        maxWidth: "100%" as const,
        flexShrink: 1,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      fileChipText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      fileChipLine: {
        color: theme.colors.accent,
        fontFamily: MONO_FONT,
        fontSize: 11,
        fontWeight: "600" as const,
      },
    }),
    [theme, compact],
  );

  const renderInlineSegments = (
    segments: InlineRichSegment[],
    keyPrefix: string,
    textColor: string,
  ) =>
    segments.map((seg, sIdx) => {
      const k = `${keyPrefix}-${sIdx}`;
      switch (seg.kind) {
        case "text":
          return <Text key={k} style={{ color: textColor }}>{seg.text}</Text>;
        case "bold":
          return (
            <Text
              key={k}
              style={{
                color: textColor,
                fontWeight: "700",
                ...(seg.italic ? { fontStyle: "italic" as const } : {}),
                ...(seg.strike ? { textDecorationLine: "line-through" as const } : {}),
              }}
            >
              {seg.text}
            </Text>
          );
        case "italic":
          return (
            <Text
              key={k}
              style={{
                color: textColor,
                fontStyle: "italic",
                ...(seg.bold ? { fontWeight: "700" as const } : {}),
                ...(seg.strike ? { textDecorationLine: "line-through" as const } : {}),
              }}
            >
              {seg.text}
            </Text>
          );
        case "strike":
          return (
            <Text
              key={k}
              style={{
                color: textColor,
                textDecorationLine: "line-through",
                ...(seg.bold ? { fontWeight: "700" as const } : {}),
                ...(seg.italic ? { fontStyle: "italic" as const } : {}),
              }}
            >
              {seg.text}
            </Text>
          );
        case "code":
          return (
            <Text
              key={k}
              style={[
                styles.inlineCode,
                seg.bold ? { fontWeight: "700" as const } : null,
                seg.italic ? { fontStyle: "italic" as const } : null,
                seg.strike ? { textDecorationLine: "line-through" as const } : null,
              ]}
            >
              {seg.text}
            </Text>
          );
        case "external-link":
          return (
            <Text
              key={k}
              accessibilityRole="link"
              testID={testID ? `${testID}-ext-${sIdx}` : undefined}
              style={[
                styles.inlineExternalLink,
                seg.bold ? { fontWeight: "700" as const } : null,
                seg.italic ? { fontStyle: "italic" as const } : null,
                seg.strike ? { textDecorationLine: "underline line-through" as const } : null,
              ]}
              onPress={() => handleOpenExternalUrl(seg.url)}
            >
              {seg.label}
            </Text>
          );
        case "file-link": {
          const lineBadge = formatLineRangeBadge(seg.ref.lineStart, seg.ref.lineEnd);
          const alreadyHasLine =
            lineBadge && (seg.label.includes(lineBadge) || seg.label.includes(`:${seg.ref.lineStart}`));
          return (
            <Text
              key={k}
              accessibilityRole="link"
              accessibilityLabel={`预览文件 ${seg.ref.displayLabel}`}
              testID={testID ? `${testID}-filelink-${sIdx}` : undefined}
              style={[
                styles.inlineFileLink,
                seg.bold ? { fontWeight: "700" as const } : null,
                seg.italic ? { fontStyle: "italic" as const } : null,
                seg.strike ? { textDecorationLine: "underline line-through" as const } : null,
              ]}
              onPress={() => onOpenFileLink?.(seg.ref)}
            >
              {seg.label}
              {lineBadge && !alreadyHasLine ? ` (${lineBadge})` : ""}
            </Text>
          );
        }
      }
    });

  const renderRichLine = (line: RichMarkdownLine, bIdx: number, lIdx: number) => {
    const k = `rb-${bIdx}-l-${lIdx}`;
    if (line.kind === "blank") return null;
    if (line.kind === "hr") return <View key={k} style={styles.richHr} />;
    if (line.kind === "heading") {
      const level = line.level ?? 3;
      const fontSize =
        level === 1 ? (compact ? 18 : 20) : level === 2 ? (compact ? 16 : 18) : compact ? 15 : 16;
      return (
        <Text
          key={k}
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize,
            lineHeight: fontSize + 7,
            fontWeight: "700",
          }}
        >
          {renderInlineSegments(line.segments, k, theme.colors.foreground)}
        </Text>
      );
    }
    if (line.kind === "quote") {
      return (
        <View key={k} style={styles.richQuoteBox}>
          <Text selectable style={styles.richQuoteText}>
            {renderInlineSegments(line.segments, k, theme.colors.foregroundMuted)}
          </Text>
        </View>
      );
    }
    if (line.kind === "list-item") {
      const padLeft = (line.level ?? 0) * 14;
      return (
        <View key={k} style={[styles.richListRow, padLeft > 0 ? { paddingLeft: padLeft } : null]}>
          <Text style={styles.richListMarker}>{line.marker || "•"}</Text>
          <Text selectable style={[styles.richParagraph, { flex: 1 }]}>
            {renderInlineSegments(line.segments, k, theme.colors.foreground)}
          </Text>
        </View>
      );
    }
    return (
      <Text key={k} selectable style={styles.richParagraph}>
        {renderInlineSegments(line.segments, k, theme.colors.foreground)}
      </Text>
    );
  };

  if (!markdown.trim()) {
    return <Text style={styles.emptyText}>(空内容)</Text>;
  }

  if (mode === "raw") {
    const rawSliced =
      !rawExpanded && markdown.length > RAW_PREVIEW_CHAR_CAP
        ? sliceGraphemes(markdown, RAW_PREVIEW_CHAR_CAP)
        : markdown;
    const isHugeRaw = rawExpanded
      ? hasMoreGraphemesThan(markdown, RAW_PREVIEW_CHAR_CAP)
      : rawSliced.length < markdown.length;
    const shownRaw = isHugeRaw && !rawExpanded ? `${rawSliced}\n…` : markdown;
    const totalRawChars = isHugeRaw && !rawExpanded ? countGraphemes(markdown) : 0;
    return (
      <View style={styles.rawBox} testID={testID ? `${testID}-raw` : "markdown-raw"}>
        <Text selectable style={styles.rawText}>
          {shownRaw}
        </Text>
        {isHugeRaw ? (
          <Pressable
            accessibilityRole="button"
            testID={testID ? `${testID}-raw-toggle` : "markdown-raw-toggle"}
            style={styles.rawTruncateBtn}
            onPress={() => setRawExpanded((v) => !v)}
          >
            <Text style={styles.rawTruncateText}>
              {rawExpanded
                ? "收起超长源码"
                : `仅显示前 ${Math.round(RAW_PREVIEW_CHAR_CAP / 1024)}K 字符（共 ${Math.round(totalRawChars / 1024)}K），点击显示全部`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const blocks = interactive?.blocks ?? [];
  const fileRefs = interactive?.fileRefs ?? [];
  const renderChips = Boolean(onOpenFileLink && showFileChips !== false && fileRefs.length > 0);

  // Fast path for plain Markdown messages with no fenced code blocks and no file refs
  if (blocks.length === 1 && blocks[0].kind === "markdown" && !renderChips) {
    return (
      <View style={styles.previewWrap} testID={testID ? `${testID}-preview` : "markdown-preview"}>
        <HostMarkdownBlock
          markdown={blocks[0].markdown}
          theme={theme}
          testID={testID ? `${testID}-block-0` : "markdown-block-0"}
        />
      </View>
    );
  }

  return (
    <View style={styles.previewWrap} testID={testID ? `${testID}-preview` : "markdown-preview"}>
      {safeHtmlDocument ? (
        <Text style={styles.emptyText}>HTML 安全预览 · 已移除脚本与可执行内容</Text>
      ) : null}
      {blocks.map((block, bIdx) => {
        if (block.kind === "markdown") {
          return (
            <HostMarkdownBlock
              key={`md-${bIdx}`}
              markdown={block.markdown}
              theme={theme}
              testID={testID ? `${testID}-block-${bIdx}` : `markdown-block-${bIdx}`}
            />
          );
        }
        if (block.kind === "code") {
          return (
            <CodeBlockCard
              key={`code-${bIdx}`}
              language={block.language}
              code={block.code}
              theme={theme}
              compact={compact}
              testID={testID ? `${testID}-code-${bIdx}` : `vsc-code-${bIdx}`}
              onCopyCode={onCopyCode}
            />
          );
        }
        return (
          <View
            key={`rich-${bIdx}`}
            style={styles.richBlock}
            testID={testID ? `${testID}-rich-${bIdx}` : undefined}
          >
            {block.lines.map((line, lIdx) => renderRichLine(line, bIdx, lIdx))}
          </View>
        );
      })}

      {renderChips ? (
        <View style={styles.chipsWrap} testID={testID ? `${testID}-file-chips` : "vsc-file-chips"}>
          {fileRefs.slice(0, 12).map((ref, fIdx) => {
            const base = fileBasenameCrossPlatform(ref.path) || ref.displayLabel;
            const lineBadge = formatLineRangeBadge(ref.lineStart, ref.lineEnd);
            return (
              <Pressable
                key={`chip-${fIdx}-${ref.path}-${ref.lineStart ?? ""}`}
                accessibilityRole="button"
                accessibilityLabel={`预览文件 ${base}${lineBadge ? ` ${lineBadge}` : ""}`}
                testID={testID ? `${testID}-file-chip-${fIdx}` : `vsc-file-chip-${fIdx}`}
                style={styles.fileChip}
                onPress={() => onOpenFileLink?.(ref)}
              >
                <Icon name="FileText" size={13} color={theme.colors.accent} />
                <Text style={styles.fileChipText} numberOfLines={1}>
                  {base}
                </Text>
                {lineBadge ? <Text style={styles.fileChipLine}>{lineBadge}</Text> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});
