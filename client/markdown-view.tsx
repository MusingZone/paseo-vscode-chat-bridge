import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText } from "@getpaseo/plugin/client/ui";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type StyleProp,
  type TextStyle,
} from "react-native";
import {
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
import { useOperationToast as useToast } from "./operation-toast";
import { SelectableOutputText } from "./selectable-output-text";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

export type MarkdownDisplayMode = "preview" | "raw";

const RAW_PREVIEW_CHAR_CAP = 262_144;

/** Past this many rich lines, plain content falls back to the host Markdown renderer. */
export const MAX_PLAIN_RICH_LINES = 120;
const MAX_RICH_SELECTION_LINES = 24;
const MAX_RICH_SELECTION_CHARS = 1800;

export interface MarkdownViewProps {
  markdown: string;
  mode: MarkdownDisplayMode;
  theme: PluginTheme;
  compact: boolean;
  testID?: string;
  /**
   * Long document reading (file preview): only paragraphs containing file links stay as
   * tappable rich lines; everything else renders through host Markdown in merged chunks.
   */
  documentMode?: boolean;
  /** Invoked when the user taps a parsed local file link, inline file mention, or quick-tap file chip. */
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  /** Optional hook notified after copying a fenced code block. */
  onCopyCode?: (code: string, language: string) => void;
  /** Reports native read-only range selection so enclosing scroll views stop competing with handles. */
  onSelectionActiveChange?: (active: boolean) => void;
  /** Use an independent native Text layout to remove estimator-only rows, never to grow. */
  allowNativeHeightFit?: boolean;
  /** Whether to show deduplicated quick-tap file chips below the message (default true when onOpenFileLink is set). */
  showFileChips?: boolean;
}

function isSafeExternalHref(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return lower.startsWith("https://") || lower.startsWith("http://");
}

function inlineSegmentsToSelectionText(segments: InlineRichSegment[]): string {
  return segments
    .map((segment) => {
      if (segment.kind === "file-link") {
        const lineBadge = formatLineRangeBadge(
          segment.ref.lineStart,
          segment.ref.lineEnd,
        );
        const alreadyHasLine =
          lineBadge &&
          (segment.label.includes(lineBadge) ||
            segment.label.includes(`:${segment.ref.lineStart}`));
        return `${segment.label}${lineBadge && !alreadyHasLine ? ` (${lineBadge})` : ""}`;
      }
      return "label" in segment ? segment.label : segment.text;
    })
    .join("");
}

interface CodeBlockCardProps {
  language: string;
  code: string;
  theme: PluginTheme;
  compact: boolean;
  allowNativeHeightFit?: boolean;
  testID?: string;
  onCopyCode?: (code: string, language: string) => void;
  onSelectionActiveChange?: (active: boolean) => void;
}

const CodeBlockCard = memo(function CodeBlockCard({
  language,
  code,
  theme,
  compact,
  allowNativeHeightFit = false,
  testID,
  onCopyCode,
  onSelectionActiveChange,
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
          <SelectableOutputText
            text={code}
            noWrap
            allowNativeHeightFit={allowNativeHeightFit}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            testID={testID ? `${testID}-selectable-code` : "vsc-code-selectable"}
            style={{
              color: theme.colors.foreground,
              fontFamily: MONO_FONT,
              fontSize: compact ? 12 : 13,
              lineHeight: compact ? 18 : 20,
            }}
          />
        </ScrollView>
      )}
    </View>
  );
});

interface HostMarkdownBlockProps {
  markdown: string;
  testID?: string;
}

const HostMarkdownBlock = memo(function HostMarkdownBlock({
  markdown,
  testID,
}: HostMarkdownBlockProps) {
  // Collapse 2+ consecutive blank lines to 1 before passing to SDK <Markdown>,
  // which adds its own paragraph spacing that amplifies the visual gap.
  const collapsed = markdown.replace(/\n{3,}/g, "\n\n");
  return (
    <View testID={testID ? `${testID}-host` : undefined}>
      <Markdown>{collapsed}</Markdown>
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
  documentMode = false,
  onOpenFileLink,
  onCopyCode,
  onSelectionActiveChange,
  allowNativeHeightFit = false,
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
    const full = splitMarkdownIntoInteractiveBlocks(previewMarkdown);
    return full.plainRichLineCount > MAX_PLAIN_RICH_LINES
      ? splitMarkdownIntoInteractiveBlocks(previewMarkdown, { richOnlyForFileLinks: true })
      : full;
  }, [previewMarkdown, mode, onOpenFileLink, documentMode]);

  const externalLinks = useMemo(() => {
    const seen = new Set<string>();
    const links: Array<{ label: string; url: string }> = [];
    for (const block of interactive?.blocks ?? []) {
      if (block.kind !== "rich") continue;
      for (const line of block.lines) {
        for (const segment of line.segments) {
          if (
            segment.kind !== "external-link" ||
            !isSafeExternalHref(segment.url) ||
            seen.has(segment.url)
          ) {
            continue;
          }
          seen.add(segment.url);
          links.push({ label: segment.label, url: segment.url });
          if (links.length >= 12) return links;
        }
      }
    }
    return links;
  }, [interactive]);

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
      richInteractiveLine: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "baseline" as const,
        minWidth: 0,
      },
      richInteractiveText: {
        color: theme.colors.foreground,
        flexShrink: 1,
        fontSize: compact ? 14 : 15,
        lineHeight: compact ? 21 : 22,
      },
      richInteractiveLink: {
        minHeight: 22,
        justifyContent: "center" as const,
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
      richInlineActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingTop: 2,
      },
      richInlineAction: {
        minHeight: MIN_TOUCH_TARGET,
        maxWidth: "100%" as const,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      richInlineActionText: {
        color: theme.colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
        flexShrink: 1,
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

  const renderWebInteractiveSegments = (
    segments: InlineRichSegment[],
    keyPrefix: string,
    textStyle: StyleProp<TextStyle>,
  ) =>
    segments.map((seg, sIdx) => {
      const k = `${keyPrefix}-web-${sIdx}`;
      if (seg.kind === "file-link") {
        const lineBadge = formatLineRangeBadge(seg.ref.lineStart, seg.ref.lineEnd);
        return (
          <Pressable
            key={k}
            accessibilityRole="link"
            accessibilityLabel={`预览文件 ${seg.ref.displayLabel}`}
            testID={testID ? `${testID}-filelink-${sIdx}` : undefined}
            style={styles.richInteractiveLink}
            onPress={() => onOpenFileLink?.(seg.ref)}
          >
            <Text
              style={[
                textStyle,
                styles.inlineFileLink,
                seg.bold ? { fontWeight: "700" as const } : null,
                seg.italic ? { fontStyle: "italic" as const } : null,
                seg.strike ? { textDecorationLine: "underline line-through" as const } : null,
              ]}
            >
              {seg.label}
              {lineBadge ? ` (${lineBadge})` : ""}
            </Text>
          </Pressable>
        );
      }
      if (seg.kind === "external-link" && isSafeExternalHref(seg.url)) {
        return (
          <Pressable
            key={k}
            accessibilityRole="link"
            accessibilityLabel={`打开外部链接 ${seg.label}`}
            testID={testID ? `${testID}-ext-${sIdx}` : undefined}
            style={styles.richInteractiveLink}
            onPress={() => handleOpenExternalUrl(seg.url)}
          >
            <Text
              style={[
                textStyle,
                styles.inlineExternalLink,
                seg.bold ? { fontWeight: "700" as const } : null,
                seg.italic ? { fontStyle: "italic" as const } : null,
                seg.strike ? { textDecorationLine: "underline line-through" as const } : null,
              ]}
            >
              {seg.label}
            </Text>
          </Pressable>
        );
      }
      return (
        <Text key={k} style={[textStyle, styles.richInteractiveText]}>
          {seg.kind === "text"
            ? seg.text
            : seg.kind === "bold" ||
                seg.kind === "italic" ||
                seg.kind === "strike" ||
                seg.kind === "code"
              ? seg.text
              : ""}
        </Text>
      );
    });

  const renderIosRichActions = (segments: InlineRichSegment[], keyPrefix: string) => {
    if (Platform.OS !== "ios") return null;
    const actions = segments.flatMap((segment, sIdx) => {
      if (segment.kind === "file-link") {
        const lineBadge = formatLineRangeBadge(segment.ref.lineStart, segment.ref.lineEnd);
        return [(
          <Pressable
            key={`${keyPrefix}-file-${sIdx}`}
            accessibilityRole="button"
            accessibilityLabel={`预览文件 ${segment.ref.displayLabel}`}
            testID={testID ? `${testID}-filelink-${sIdx}` : undefined}
            style={styles.richInlineAction}
            onPress={() => onOpenFileLink?.(segment.ref)}
          >
            <Icon name="FileText" size={12} color={theme.colors.accent} />
            <Text style={styles.richInlineActionText} numberOfLines={1}>
              {segment.label}{lineBadge ? ` ${lineBadge}` : ""}
            </Text>
          </Pressable>
        )];
      }
      if (segment.kind === "external-link" && isSafeExternalHref(segment.url)) {
        return [(
          <Pressable
            key={`${keyPrefix}-external-${sIdx}`}
            accessibilityRole="link"
            accessibilityLabel={`打开外部链接 ${segment.label}`}
            testID={testID ? `${testID}-ext-${sIdx}` : undefined}
            style={styles.richInlineAction}
            onPress={() => handleOpenExternalUrl(segment.url)}
          >
            <Icon name="ExternalLink" size={12} color={theme.colors.accent} />
            <Text style={styles.richInlineActionText} numberOfLines={1}>{segment.label}</Text>
          </Pressable>
        )];
      }
      return [];
    });
    return actions.length > 0
      ? <View style={styles.richInlineActions}>{actions}</View>
      : null;
  };

  const renderRichLine = (line: RichMarkdownLine, bIdx: number, lIdx: number) => {
    const k = `rb-${bIdx}-l-${lIdx}`;
    const renderWebLinks =
      Platform.OS === "web" &&
      line.segments.some(
        (segment) => segment.kind === "file-link" || segment.kind === "external-link",
      );
    if (line.kind === "blank") return null;
    if (line.kind === "hr") return <View key={k} style={styles.richHr} />;
    if (line.kind === "heading") {
      const level = line.level ?? 3;
      const fontSize =
        level === 1 ? (compact ? 18 : 20) : level === 2 ? (compact ? 16 : 18) : compact ? 15 : 16;
      return (
        <View key={k} style={{ gap: 4 }}>
        {renderWebLinks ? (
          <View style={styles.richInteractiveLine}>
            {renderWebInteractiveSegments(
              line.segments,
              k,
              { color: theme.colors.foreground, fontSize, lineHeight: fontSize + 7, fontWeight: "700" },
            )}
          </View>
        ) : (
        <SelectableOutputText
          text={inlineSegmentsToSelectionText(line.segments)}
          selectionColor={theme.colors.accent}
          allowNativeHeightFit={allowNativeHeightFit}
          onSelectionActiveChange={onSelectionActiveChange}
          testID={testID ? `${testID}-rich-text-${bIdx}-${lIdx}` : undefined}
          style={{
            color: theme.colors.foreground,
            fontSize,
            lineHeight: fontSize + 7,
            fontWeight: "700",
          }}
        >
          {Platform.OS === "ios"
            ? undefined
            : renderInlineSegments(line.segments, k, theme.colors.foreground)}
        </SelectableOutputText>
        )}
        {renderIosRichActions(line.segments, k)}
        </View>
      );
    }
    if (line.kind === "quote") {
      return (
        <View key={k} style={styles.richQuoteBox}>
          {renderWebLinks ? (
            <View style={styles.richInteractiveLine}>
              {renderWebInteractiveSegments(line.segments, k, styles.richQuoteText)}
            </View>
          ) : (
          <SelectableOutputText
            text={inlineSegmentsToSelectionText(line.segments)}
            selectionColor={theme.colors.accent}
            allowNativeHeightFit={allowNativeHeightFit}
            onSelectionActiveChange={onSelectionActiveChange}
            testID={testID ? `${testID}-rich-text-${bIdx}-${lIdx}` : undefined}
            style={styles.richQuoteText}
          >
            {Platform.OS === "ios"
              ? undefined
              : renderInlineSegments(line.segments, k, theme.colors.foregroundMuted)}
          </SelectableOutputText>
          )}
          {renderIosRichActions(line.segments, k)}
        </View>
      );
    }
    if (line.kind === "list-item") {
      const padLeft = (line.level ?? 0) * 14;
      return (
        <View key={k} style={[styles.richListRow, padLeft > 0 ? { paddingLeft: padLeft } : null]}>
          {Platform.OS === "ios" ? null : (
            <Text style={styles.richListMarker}>{line.marker || "•"}</Text>
          )}
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            {renderWebLinks ? (
              <View style={styles.richInteractiveLine}>
                {renderWebInteractiveSegments(line.segments, k, styles.richParagraph)}
              </View>
            ) : (
            <SelectableOutputText
              text={`${Platform.OS === "ios" ? `${line.marker || "•"} ` : ""}${inlineSegmentsToSelectionText(line.segments)}`}
              selectionColor={theme.colors.accent}
              allowNativeHeightFit={allowNativeHeightFit}
              onSelectionActiveChange={onSelectionActiveChange}
              testID={testID ? `${testID}-rich-text-${bIdx}-${lIdx}` : undefined}
              style={styles.richParagraph}
            >
              {Platform.OS === "ios"
                ? undefined
                : renderInlineSegments(line.segments, k, theme.colors.foreground)}
            </SelectableOutputText>
            )}
            {renderIosRichActions(line.segments, k)}
          </View>
        </View>
      );
    }
    return (
      <View key={k} style={{ gap: 4 }}>
      {renderWebLinks ? (
        <View style={styles.richInteractiveLine}>
          {renderWebInteractiveSegments(line.segments, k, styles.richParagraph)}
        </View>
      ) : (
      <SelectableOutputText
        text={inlineSegmentsToSelectionText(line.segments)}
        selectionColor={theme.colors.accent}
        allowNativeHeightFit={allowNativeHeightFit}
        onSelectionActiveChange={onSelectionActiveChange}
        testID={testID ? `${testID}-rich-text-${bIdx}-${lIdx}` : undefined}
        style={styles.richParagraph}
      >
        {Platform.OS === "ios"
          ? undefined
          : renderInlineSegments(line.segments, k, theme.colors.foreground)}
      </SelectableOutputText>
      )}
      {renderIosRichActions(line.segments, k)}
      </View>
    );
  };

  const hasInteractiveSegment = (line: RichMarkdownLine) =>
    line.segments.some(
      (segment) => segment.kind === "file-link" || segment.kind === "external-link",
    );

  const richLineToSelectionText = (line: RichMarkdownLine) => {
    if (line.kind === "blank") return "";
    const body = inlineSegmentsToSelectionText(line.segments);
    if (line.kind === "list-item") {
      return `${"  ".repeat(Math.min(3, line.level ?? 0))}${line.marker || "•"} ${body}`;
    }
    if (line.kind === "quote") return `> ${body}`;
    if (line.kind === "heading") return body;
    if (line.kind === "hr") return "────────";
    return body;
  };

  const isPlainSelectableLine = (line: RichMarkdownLine) =>
    line.kind !== "hr" && !hasInteractiveSegment(line);

  const renderRichLines = (lines: RichMarkdownLine[], bIdx: number): ReactNode[] => {
    const rendered: ReactNode[] = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (!line || !isPlainSelectableLine(line)) {
        rendered.push(renderRichLine(line, bIdx, index));
        index += 1;
        continue;
      }

      const start = index;
      const grouped: RichMarkdownLine[] = [];
      let groupedChars = 0;
      while (index < lines.length) {
        const candidate = lines[index];
        if (!candidate || !isPlainSelectableLine(candidate)) break;
        const candidateLength =
          candidate.kind === "blank"
            ? 1
            : richLineToSelectionText(candidate).length + 1;
        if (
          grouped.length > 0 &&
          (grouped.length >= MAX_RICH_SELECTION_LINES ||
            groupedChars + candidateLength > MAX_RICH_SELECTION_CHARS)
        ) {
          break;
        }
        grouped.push(candidate);
        groupedChars += candidateLength;
        index += 1;
      }
      const displayLines = grouped;
      const textParts = displayLines.map(richLineToSelectionText);
      const text = textParts.join("\n");
      if (!text.trim()) continue;
      rendered.push(
        <SelectableOutputText
          key={`rb-${bIdx}-l-${start}`}
          text={text}
          selectionColor={theme.colors.accent}
          allowNativeHeightFit={allowNativeHeightFit}
          onSelectionActiveChange={onSelectionActiveChange}
          testID={testID ? `${testID}-rich-text-${bIdx}-${start}` : undefined}
          style={styles.richParagraph}
        >
          {Platform.OS === "ios"
            ? undefined
            : displayLines.map((item, groupedIndex) => (
                <Text key={`${bIdx}-${start}-${groupedIndex}`}>
                  {groupedIndex > 0 ? "\n" : null}
                  {item.kind === "blank"
                    ? ""
                    : renderInlineSegments(
                    item.segments,
                    `rb-${bIdx}-l-${start + groupedIndex}`,
                    theme.colors.foreground,
                  )}
                </Text>
              ))}
        </SelectableOutputText>,
      );
    }
    return rendered;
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
        <SelectableOutputText
          text={shownRaw}
          selectionColor={theme.colors.accent}
          allowNativeHeightFit={allowNativeHeightFit}
          onSelectionActiveChange={onSelectionActiveChange}
          testID={testID ? `${testID}-raw-selectable` : "markdown-raw-selectable"}
          style={styles.rawText}
        />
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
              allowNativeHeightFit={allowNativeHeightFit}
              testID={testID ? `${testID}-code-${bIdx}` : `vsc-code-${bIdx}`}
              onCopyCode={onCopyCode}
              onSelectionActiveChange={onSelectionActiveChange}
            />
          );
        }
        return (
          <View
            key={`rich-${bIdx}`}
            style={styles.richBlock}
            testID={testID ? `${testID}-rich-${bIdx}` : undefined}
          >
            {renderRichLines(block.lines, bIdx)}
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
      {Platform.OS === "ios" && showFileChips !== false && externalLinks.length > 0 ? (
        <View style={styles.chipsWrap} testID={testID ? `${testID}-external-links` : "vsc-external-links"}>
          {externalLinks.map((link, index) => (
            <Pressable
              key={`${link.url}-${index}`}
              accessibilityRole="link"
              accessibilityLabel={`打开外部链接 ${link.label}`}
              testID={testID ? `${testID}-external-chip-${index}` : `vsc-external-chip-${index}`}
              style={styles.fileChip}
              onPress={() => handleOpenExternalUrl(link.url)}
            >
              <Icon name="ExternalLink" size={13} color={theme.colors.accent} />
              <Text style={styles.fileChipText} numberOfLines={1}>
                {link.label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
});
