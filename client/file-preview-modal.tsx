import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import {
  filePreviewRpc,
  type FilePreviewDirectoryEntry,
  type FilePreviewResult,
} from "../shared/contracts";
import {
  fileBasenameCrossPlatform,
  formatLineRangeBadge,
  resolveFileLinkPathFromBase,
  type ParsedFileLinkRef,
} from "../shared/file-links";
import { formatFileSizeShort } from "../shared/formatters";
import { htmlToSafeMarkdown } from "../shared/html-preview";
import { MarkdownView } from "./markdown-view";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
  useOutputTextScrollFreeze,
} from "./selectable-output-text";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

type PreviewNavigation = PluginScreenProps["navigation"];

export interface FilePreviewModalProps {
  open: boolean;
  onClose: () => void;
  target: ParsedFileLinkRef | null;
  sessionUri: string;
  chatUri?: string | null;
  workspaceFolder?: string | null;
  host?: { id: string; label: string } | null;
  navigation?: PreviewNavigation;
  theme: PluginTheme;
  compact: boolean;
  onInsertToComposer?: (snippet: string) => void;
}

const DEFAULT_WINDOW_LINES = 120;
const DEFAULT_WINDOW_BYTES = 32 * 1024;

interface PreviewNavFrame {
  rawPath: string;
  displayLabel: string;
  lineStart: number | null;
  lineEnd: number | null;
}

export function FilePreviewModal({
  open,
  onClose,
  target,
  sessionUri,
  chatUri = null,
  workspaceFolder = null,
  host = null,
  theme,
  compact,
  onInsertToComposer,
}: FilePreviewModalProps) {
  const toast = useToast();
  const fetchPreview = useRpc(filePreviewRpc);
  const fetchPreviewRef = useRef(fetchPreview);
  useLayoutEffect(() => {
    fetchPreviewRef.current = fetchPreview;
  }, [fetchPreview]);

  const [navStack, setNavStack] = useState<PreviewNavFrame[]>([]);
  const [windowStartLine, setWindowStartLine] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [readerMode, setReaderMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [data, setData] = useState<FilePreviewResult | null>(null);
  const requestSeqRef = useRef(0);
  const outputScrollFreeze = useOutputTextScrollFreeze();
  const resetOutputScrollFreeze = outputScrollFreeze.reset;

  const activeFrame: PreviewNavFrame | null =
    navStack.length > 0
      ? navStack[navStack.length - 1]
      : target
        ? {
            rawPath: target.raw || target.path,
            displayLabel: target.displayLabel || fileBasenameCrossPlatform(target.path),
            lineStart: target.lineStart,
            lineEnd: target.lineEnd,
          }
        : null;

  // Reset stack, stale preview data & default view mode whenever closed or a new root target opens
  useEffect(() => {
    if (!open || !target) {
      requestSeqRef.current += 1;
      resetOutputScrollFreeze();
      setNavStack([]);
      setWindowStartLine(null);
      setData(null);
      setLoading(false);
      setRpcError(null);
      setReaderMode(false);
      return;
    }
    setData(null);
    setRpcError(null);
    setReaderMode(false);
    setNavStack([
      {
        rawPath: target.raw || target.path,
        displayLabel: target.displayLabel || fileBasenameCrossPlatform(target.path),
        lineStart: target.lineStart,
        lineEnd: target.lineEnd,
      },
    ]);
    setWindowStartLine(null);
    // Reading documents always starts in rendered Preview mode. Source remains one tap
    // away for line-level inspection/highlighting.
    setViewMode("preview");
  }, [
    open,
    target?.raw,
    target?.path,
    target?.lineStart,
    target?.lineEnd,
    target?.displayLabel,
    resetOutputScrollFreeze,
  ]);

  const loadPreview = useCallback(
    (frame: PreviewNavFrame, explicitStartLine: number | null) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setData(null);
      setLoading(true);
      setRpcError(null);
      void fetchPreviewRef.current({
        sessionUri,
        chatUri,
        rawPath: frame.rawPath,
        lineStart: frame.lineStart,
        lineEnd: frame.lineEnd,
        windowStartLine: explicitStartLine,
        maxLines: DEFAULT_WINDOW_LINES,
        maxBytes: DEFAULT_WINDOW_BYTES,
        workspaceHint: workspaceFolder,
        allowExternalAbsolute: true,
      })
        .then((res) => {
          if (requestSeqRef.current !== seq) return;
          setData(res);
          setLoading(false);
          if (res.kind !== "markdown" && res.kind !== "html") {
            setViewMode("source");
          } else if (explicitStartLine === null) {
            setViewMode("preview");
          }
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq) return;
          const msg = err instanceof Error ? err.message : String(err);
          setRpcError(msg || "无法从主机读取文件（请检查主机在线状态）");
          setLoading(false);
        });
    },
    [sessionUri, chatUri, workspaceFolder],
  );

  useEffect(() => {
    if (!open || !activeFrame) return;
    loadPreview(activeFrame, windowStartLine);
  }, [open, activeFrame?.rawPath, activeFrame?.lineStart, activeFrame?.lineEnd, windowStartLine, loadPreview]);

  const handleCopy = useCallback(
    (text: string, label: string) => {
      void copyText(text)
        .then(() => toast.show(`已复制${label}`, { variant: "success", durationMs: 1600 }))
        .catch(() => toast.error(`复制${label}失败`));
    },
    [toast],
  );

  const handleInsertRef = useCallback(() => {
    if (!onInsertToComposer || !data) return;
    const pathToken = data.relativePath || data.resolvedPath || activeFrame?.rawPath || "";
    if (!pathToken) return;
    const badge = formatLineRangeBadge(data.highlightStartLine, data.highlightEndLine);
    const snippet = badge ? `\`${pathToken}#${badge}\`` : `\`${pathToken}\``;
    onInsertToComposer(snippet);
    toast.show("已引用到追问输入框", { variant: "success", durationMs: 1600 });
    onClose();
  }, [onInsertToComposer, data, activeFrame, toast, onClose]);

  const handleOpenDirectoryEntry = useCallback((entry: FilePreviewDirectoryEntry) => {
    setWindowStartLine(null);
    setNavStack((prev) => [
      ...prev,
      {
        rawPath: entry.path,
        displayLabel: entry.name,
        lineStart: null,
        lineEnd: null,
      },
    ]);
  }, []);

  const handlePopDirectory = useCallback(() => {
    setWindowStartLine(null);
    setNavStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  const handleOpenInlineFileLink = useCallback(
    (ref: ParsedFileLinkRef) => {
      const relativeToCurrent =
        !ref.isAbsolute && !ref.isHomeRelative && data?.resolvedPath
          ? resolveFileLinkPathFromBase(data.resolvedPath, ref.path)
          : null;
      setWindowStartLine(null);
      setNavStack((prev) => [
        ...prev,
        {
          rawPath: relativeToCurrent || ref.raw || ref.path,
          displayLabel: ref.displayLabel || fileBasenameCrossPlatform(ref.path),
          lineStart: ref.lineStart,
          lineEnd: ref.lineEnd,
        },
      ]);
    },
    [data?.resolvedPath],
  );

  const title = data?.fileName || activeFrame?.displayLabel || "文件预览";
  const lineBadge = formatLineRangeBadge(
    data?.highlightStartLine ?? activeFrame?.lineStart,
    data?.highlightEndLine ?? activeFrame?.lineEnd,
  );
  const scopeLabel =
    data?.scope === "workspace"
      ? "工作区"
      : data?.scope === "session_referenced"
        ? "对话引用"
        : data?.scope === "external"
          ? "外部文件"
        : data?.scope === "external_blocked"
          ? "已阻止"
          : "";

  const sourceLines = useMemo(() => {
    if (!data?.content) return [];
    const baseLine = data.startLine ?? 1;
    return data.content.split("\n").map((text, idx) => ({
      lineNo: baseLine + idx,
      text,
    }));
  }, [data?.content, data?.startLine]);

  const sourceText = useMemo(() => sourceLines.map((row) => row.text).join("\n"), [sourceLines]);
  const sourceGutterText = useMemo(
    () => sourceLines.map((row) => String(row.lineNo)).join("\n"),
    [sourceLines],
  );
  const sourceLineHeight = compact ? 18 : 20;

  const renderedMarkdown = useMemo(() => {
    if (!data?.content) return "";
    if (data.kind === "markdown") return data.content;
    if (data.kind === "html") return htmlToSafeMarkdown(data.content);
    return "";
  }, [data?.kind, data?.content]);

  const styles = useMemo(
    () => ({
      overlay: {
        position: "absolute" as const,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 1000,
        elevation: 1000,
        backgroundColor: theme.colors.surface0,
      },
      titleBar: {
        minHeight: MIN_TOUCH_TARGET + 8,
        paddingLeft: compact ? 12 : 16,
        paddingRight: compact ? 4 : 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      titleText: {
        flex: 1,
        minWidth: 0,
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      closeBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      body: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      metaBox: {
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      pathRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      pathText: {
        flex: 1,
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: 12,
      },
      badgeRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      badge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      badgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      actionBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 5,
      },
      actionBtnActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      actionBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      scrollContent: {
        padding: compact ? 12 : 16,
        paddingBottom: 32,
        gap: 10,
      },
      sourceLineRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        paddingHorizontal: 4,
      },
      sourceLineHighlighted: {
        backgroundColor: theme.colors.surface2,
        borderLeftWidth: 3,
        borderLeftColor: theme.colors.accent,
      },
      lineNum: {
        width: 44,
        textAlign: "right" as const,
        paddingRight: 10,
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: compact ? 11 : 12,
        lineHeight: compact ? 18 : 20,
      },
      lineText: {
        flex: 1,
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: compact ? 12 : 13,
        lineHeight: compact ? 18 : 20,
      },
      stateBox: {
        padding: 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
        alignItems: "flex-start" as const,
      },
      stateTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      stateBody: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 20,
      },
      pagerRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingTop: 6,
      },
      dirRow: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
    }),
    [theme, compact],
  );

  const canLoadPrev = Boolean(data?.ok && data.startLine && data.startLine > 1);
  const canLoadNext = Boolean(
    data?.ok && data.endLine && data.totalLines && data.endLine < data.totalLines,
  );

  if (!open) return null;

  // A full-screen layer instead of the host Modal: on phones that Modal is a gorhom bottom sheet
  // (65%/90% snaps, pan-down-to-close) whose pan gesture steals vertical drags from the content
  // scroll and collapses the sheet; plugins cannot configure its snaps or gestures.
  return (
    <View style={styles.overlay} accessibilityViewIsModal testID="vsc-file-preview-overlay">
      <View style={styles.titleBar} testID="vsc-file-preview-titlebar">
        <Icon name={data?.kind === "directory" ? "Folder" : "FileText"} size={18} color={theme.colors.accent} />
        <Text style={styles.titleText} numberOfLines={1} accessibilityRole="header">
          {lineBadge ? `${title} (${lineBadge})` : title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭预览"
          testID="vsc-file-preview-close"
          hitSlop={8}
          style={styles.closeBtn}
          onPress={onClose}
        >
          <Icon name="X" size={20} color={theme.colors.foreground} />
        </Pressable>
      </View>
      <View style={styles.body}>
        {!readerMode ? (
        <View style={styles.metaBox} testID="vsc-file-preview-header">
          <View style={styles.pathRow}>
            {navStack.length > 1 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回上一级"
                testID="vsc-file-preview-back"
                style={[styles.actionBtn, { minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10 }]}
                onPress={handlePopDirectory}
              >
                <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
                <Text style={styles.actionBtnText}>上级</Text>
              </Pressable>
            ) : null}
            <SelectableOutputText
              text={data?.displayPath || activeFrame?.rawPath || ""}
              selectionColor={theme.colors.accent}
              style={styles.pathText}
              numberOfLines={2}
              testID="vsc-file-preview-path"
            />
          </View>

          <View style={styles.badgeRow}>
            {host?.label ? (
              <View style={styles.badge} testID="vsc-file-preview-host">
                <Text style={styles.badgeText}>主机: {host.label}</Text>
              </View>
            ) : null}
            {scopeLabel ? (
              <View style={styles.badge} testID="vsc-file-preview-scope">
                <Text style={styles.badgeText}>{scopeLabel}</Text>
              </View>
            ) : null}
            {typeof data?.sizeBytes === "number" && data.kind !== "directory" ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{formatFileSizeShort(data.sizeBytes)}</Text>
              </View>
            ) : null}
            {typeof data?.totalLines === "number" ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>
                  {data.truncated && data.startLine && data.endLine
                    ? `第 ${data.startLine}-${data.endLine} / ${data.totalLines} 行`
                    : `共 ${data.totalLines} 行`}
                </Text>
              </View>
            ) : null}
            {lineBadge ? (
              <View style={[styles.badge, { borderColor: theme.colors.accent }]}>
                <Text style={[styles.badgeText, { color: theme.colors.accent }]}>定位 {lineBadge}</Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionRow}>
            {data?.ok && (data.kind === "markdown" || data.kind === "html") ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-mode-toggle"
                style={[styles.actionBtn, styles.actionBtnActive]}
                onPress={() => setViewMode((m) => (m === "preview" ? "source" : "preview"))}
              >
                <Icon name={viewMode === "preview" ? "Code" : "Eye"} size={14} color={theme.colors.accent} />
                <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>
                  {viewMode === "preview"
                    ? "查看源码"
                    : data.kind === "html"
                      ? "HTML 预览"
                      : "Markdown 预览"}
                </Text>
              </Pressable>
            ) : null}

            {data?.ok &&
            viewMode === "preview" &&
            (data.kind === "markdown" || data.kind === "html" || data.kind === "image") ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-fullscreen"
                style={[styles.actionBtn, styles.actionBtnActive]}
                onPress={() => setReaderMode(true)}
              >
                <Icon name="Maximize2" size={14} color={theme.colors.accent} />
                <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>全屏阅读</Text>
              </Pressable>
            ) : null}

            {data?.resolvedPath ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-copy-path"
                style={styles.actionBtn}
                onPress={() => handleCopy(data.resolvedPath!, "文件路径")}
              >
                <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
                <Text style={styles.actionBtnText}>复制路径</Text>
              </Pressable>
            ) : null}

            {data?.relativePath && data.relativePath !== data.resolvedPath ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-copy-rel"
                style={styles.actionBtn}
                onPress={() => handleCopy(data.relativePath!, "相对路径")}
              >
                <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
                <Text style={styles.actionBtnText}>相对路径</Text>
              </Pressable>
            ) : null}

            {data?.ok && data.content ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-copy-content"
                style={styles.actionBtn}
                onPress={() => handleCopy(data.content!, "文件内容")}
              >
                <Icon name="Clipboard" size={13} color={theme.colors.foregroundMuted} />
                <Text style={styles.actionBtnText}>复制内容</Text>
              </Pressable>
            ) : null}

            {onInsertToComposer && data?.ok ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-insert"
                style={styles.actionBtn}
                onPress={handleInsertRef}
              >
                <Icon name="CornerDownLeft" size={13} color={theme.colors.accent} />
                <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>引用到追问</Text>
              </Pressable>
            ) : null}

          </View>
        </View>
        ) : null}

        <OutputTextLayoutBoundary frozen={outputScrollFreeze.active}>
        <ScrollView
          style={{ flex: 1 }}
          directionalLockEnabled
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScrollBeginDrag={outputScrollFreeze.onScrollBeginDrag}
          onScrollEndDrag={outputScrollFreeze.onScrollEndDrag}
          onMomentumScrollBegin={outputScrollFreeze.onMomentumScrollBegin}
          onMomentumScrollEnd={outputScrollFreeze.onMomentumScrollEnd}
          contentContainerStyle={
            readerMode
              ? { flexGrow: 1, padding: compact ? 14 : 28, paddingTop: compact ? 64 : 72 }
              : styles.scrollContent
          }
          testID="vsc-file-preview-scroll"
        >
          {readerMode ? (
            <Pressable
              accessibilityRole="button"
              testID="vsc-file-preview-exit-fullscreen"
              style={{
                position: "absolute",
                top: 10,
                right: 10,
                zIndex: 10,
                minHeight: MIN_TOUCH_TARGET,
                paddingHorizontal: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
              onPress={() => setReaderMode(false)}
            >
              <Icon name="Minimize2" size={15} color={theme.colors.foreground} />
              <Text style={styles.actionBtnText}>退出全屏</Text>
            </Pressable>
          ) : null}
          {loading ? (
            <View style={{ paddingVertical: 28, alignItems: "center", gap: 10 }} testID="vsc-file-preview-loading">
              <Loading />
              <Text style={styles.stateBody}>正在读取文件…</Text>
            </View>
          ) : rpcError ? (
            <View style={styles.stateBox} testID="vsc-file-preview-rpc-error">
              <Text style={[styles.stateTitle, { color: theme.colors.statusDanger }]}>
                无法连接到主机读取文件
              </Text>
              <Text style={styles.stateBody}>{rpcError}</Text>
              {activeFrame ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-file-preview-retry"
                  style={styles.actionBtn}
                  onPress={() => loadPreview(activeFrame, windowStartLine)}
                >
                  <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                  <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>重试</Text>
                </Pressable>
              ) : null}
            </View>
          ) : !data ? null : !data.ok || data.kind === "binary" || data.kind === "too_large" ? (
            <View
              style={[
                styles.stateBox,
                data.kind === "access_denied" ? { borderColor: theme.colors.statusDanger } : null,
              ]}
              testID={`vsc-file-preview-state-${data.kind}`}
            >
              <Text style={styles.stateTitle}>
                {data.kind === "not_found"
                  ? "文件不存在"
                  : data.kind === "access_denied"
                    ? "无权预览该文件"
                    : data.kind === "binary"
                      ? "二进制文件不支持文本预览"
                      : data.kind === "too_large"
                        ? "文件体积超出预览上限"
                        : "文件预览失败"}
              </Text>
              <Text style={styles.stateBody}>{data.error || "暂无可预览内容"}</Text>
              {data.errorCode ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11 }}>
                  错误码: {data.errorCode}
                </Text>
              ) : null}
            </View>
          ) : data.kind === "directory" ? (
            <View style={{ gap: 8 }} testID="vsc-file-preview-directory">
              <Text style={styles.stateBody}>
                目录包含 {data.entries?.length ?? 0} 项{data.truncated ? "（已截断显示前 100 项）" : ""}，点选任意文件直接预览：
              </Text>
              {(data.entries || []).length === 0 ? (
                <Text style={styles.stateBody}>(空目录)</Text>
              ) : (
                (data.entries || []).map((ent, idx) => (
                  <Pressable
                    key={`${ent.path}-${idx}`}
                    accessibilityRole="button"
                    testID={`vsc-file-preview-dir-entry-${idx}`}
                    style={styles.dirRow}
                    onPress={() => handleOpenDirectoryEntry(ent)}
                  >
                    <Icon
                      name={ent.isDirectory ? "Folder" : "FileText"}
                      size={16}
                      color={ent.isDirectory ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 14 }} numberOfLines={1}>
                      {ent.name}
                      {ent.isDirectory ? "/" : ""}
                    </Text>
                    {!ent.isDirectory && typeof ent.sizeBytes === "number" ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11 }}>
                        {formatFileSizeShort(ent.sizeBytes)}
                      </Text>
                    ) : null}
                  </Pressable>
                ))
              )}
            </View>
          ) : data.kind === "image" && data.imageDataUrl ? (
            <View style={{ gap: 10, alignItems: "center" }} testID="vsc-file-preview-image">
              <ScrollView
                minimumZoomScale={1}
                maximumZoomScale={5}
                bouncesZoom
                contentContainerStyle={{
                  alignItems: "center",
                  justifyContent: "center",
                  minHeight: readerMode ? 560 : compact ? 300 : 440,
                }}
              >
                <Image
                  source={{ uri: data.imageDataUrl }}
                  accessibilityLabel={data.fileName}
                  style={{
                    width: "100%",
                    height: readerMode ? 620 : compact ? 280 : 420,
                    borderRadius: readerMode ? 0 : 10,
                    backgroundColor: theme.colors.surface2,
                  }}
                  resizeMode="contain"
                />
              </ScrollView>
            </View>
          ) : (data.kind === "markdown" || data.kind === "html") && viewMode === "preview" ? (
            <View
              style={{ gap: 10 }}
              testID={data.kind === "html" ? "vsc-file-preview-html" : "vsc-file-preview-markdown"}
            >
              {data.truncated ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>
                    当前仅展示第 {data.startLine ?? 1}–{data.endLine ?? 1} 行（共 {data.totalLines ?? 0} 行），可翻页或切换源码
                  </Text>
                </View>
              ) : null}
              {lineBadge ? (
                <View style={[styles.badge, { alignSelf: "flex-start" }]}>
                  <Text style={styles.badgeText}>
                    已定位 {lineBadge}；切换“源码”可查看逐行高亮
                  </Text>
                </View>
              ) : null}
              <MarkdownView
                markdown={renderedMarkdown || "(空文件)"}
                mode="preview"
                theme={theme}
                compact={readerMode ? false : compact}
                onOpenFileLink={handleOpenInlineFileLink}
                documentMode
                testID={data.kind === "html" ? "vsc-html-document" : "vsc-markdown-document"}
              />
              {canLoadPrev || canLoadNext ? (
                <View style={styles.pagerRow}>
                  {canLoadPrev ? (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-file-preview-prev-page"
                      style={styles.actionBtn}
                      onPress={() => setWindowStartLine(Math.max(1, (data.startLine ?? 1) - DEFAULT_WINDOW_LINES))}
                    >
                      <Text style={styles.actionBtnText}>加载更早行</Text>
                    </Pressable>
                  ) : (
                    <View />
                  )}
                  {canLoadNext ? (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-file-preview-next-page"
                      style={styles.actionBtn}
                      onPress={() => setWindowStartLine((data.endLine ?? 0) + 1)}
                    >
                      <Text style={styles.actionBtnText}>加载后续行</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : (
            <View style={{ gap: 8 }} testID="vsc-file-preview-source">
              {canLoadPrev ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-file-preview-prev-page"
                  style={[styles.actionBtn, { alignSelf: "flex-start" }]}
                  onPress={() => setWindowStartLine(Math.max(1, (data.startLine ?? 1) - DEFAULT_WINDOW_LINES))}
                >
                  <Icon name="ChevronUp" size={14} color={theme.colors.accent} />
                  <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>
                    加载更早行（第 {Math.max(1, (data.startLine ?? 1) - DEFAULT_WINDOW_LINES)} 行起）
                  </Text>
                </Pressable>
              ) : null}

              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  paddingVertical: 6,
                  overflow: "hidden",
                }}
              >
                {sourceLines.length === 0 ? (
                  <Text style={[styles.stateBody, { padding: 10 }]}>(空文件)</Text>
                ) : (
                  <>
                    {sourceLines.map((row, idx) => {
                      const isHl =
                        data.highlightStartLine !== null &&
                        row.lineNo >= data.highlightStartLine &&
                        row.lineNo <= (data.highlightEndLine ?? data.highlightStartLine);
                      if (!isHl) return null;
                      return (
                        <View
                          key={row.lineNo}
                          pointerEvents="none"
                          testID={`vsc-file-line-hl-${row.lineNo}`}
                          style={[
                            styles.sourceLineHighlighted,
                            {
                              position: "absolute",
                              left: 0,
                              right: 0,
                              top: 6 + idx * sourceLineHeight,
                              height: sourceLineHeight,
                            },
                          ]}
                        />
                      );
                    })}
                    {/* One gutter + one selectable block: per-line native text views stall mount and fight the scroll gesture. */}
                    <View style={styles.sourceLineRow} testID="vsc-file-source-block">
                      <Text style={styles.lineNum} selectable={false}>
                        {sourceGutterText}
                      </Text>
                      <ScrollView
                        horizontal
                        nestedScrollEnabled
                        directionalLockEnabled
                        bounces={false}
                        showsHorizontalScrollIndicator
                        style={{ flex: 1 }}
                        testID="vsc-file-source-hscroll"
                      >
                        <SelectableOutputText
                          text={sourceText}
                          noWrap
                          selectionColor={theme.colors.accent}
                          style={[styles.lineText, { flex: 0, paddingRight: 12 }]}
                          testID="vsc-file-source-text"
                        />
                      </ScrollView>
                    </View>
                  </>
                )}
              </View>

              {canLoadNext ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-file-preview-next-page"
                  style={[styles.actionBtn, { alignSelf: "flex-start" }]}
                  onPress={() => setWindowStartLine((data.endLine ?? 0) + 1)}
                >
                  <Icon name="ChevronDown" size={14} color={theme.colors.accent} />
                  <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>
                    加载后续行（第 {(data.endLine ?? 0) + 1} 行起）
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </ScrollView>
        </OutputTextLayoutBoundary>
      </View>
    </View>
  );
}
