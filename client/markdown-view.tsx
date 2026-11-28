import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { sanitizeMarkdownForPreview } from "../shared/markdown";
import { MONO_FONT } from "./styles";

export type MarkdownDisplayMode = "preview" | "raw";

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
  const sanitized = useMemo(() => sanitizeMarkdownForPreview(markdown), [markdown]);
  const styles = useMemo(
    () => ({
      previewWrap: {
        flexShrink: 1,
        minWidth: 0,
      },
      rawBox: {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: compact ? 10 : 12,
      },
      rawText: {
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: compact ? 12 : 13,
        lineHeight: compact ? 18 : 20,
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
    return (
      <View style={styles.rawBox} testID={testID ? `${testID}-raw` : "markdown-raw"}>
        <Text selectable style={styles.rawText}>
          {markdown}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.previewWrap} testID={testID ? `${testID}-preview` : "markdown-preview"}>
      <Markdown>{sanitized}</Markdown>
    </View>
  );
});
