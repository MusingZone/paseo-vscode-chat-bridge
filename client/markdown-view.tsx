import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { countGraphemes, hasMoreGraphemesThan, sliceGraphemes } from "../shared/formatters";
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
}

/**
 * Renders assistant replies and rich question/confirmation descriptions using
 * Paseo 0.17.4's host `<Markdown>` renderer in Preview mode (after stripping
 * remote image auto-loads, raw HTML, and unsafe URL schemes) or verbatim
 * selectable monospace source in Raw mode.
 *
 * Memoized so completed turns never re-parse or flash during live streaming.
 */
export const MarkdownView = memo(function MarkdownView({
  markdown,
  mode,
  theme,
  compact,
  testID,
}: MarkdownViewProps) {
  const [rawExpanded, setRawExpanded] = useState(false);
  useEffect(() => {
    setRawExpanded(false);
  }, [markdown, mode]);

  const sanitized = useMemo(
    () => (mode === "preview" && markdown.trim() ? sanitizeMarkdownForPreview(markdown) : ""),
    [markdown, mode],
  );
  const styles = useMemo(
    () => ({
      previewWrap: {
        flexShrink: 1,
        minWidth: 0,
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
    }),
    [theme, compact],
  );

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

  return (
    <View style={styles.previewWrap} testID={testID ? `${testID}-preview` : "markdown-preview"}>
      <Markdown>{sanitized}</Markdown>
    </View>
  );
});
