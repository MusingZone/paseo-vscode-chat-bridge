import type { PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { type PluginScreenProps, usePaseo, useRpc, useWorkspaces } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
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
  normalizeComparablePath,
  resolveFileLinkPathFromBase,
  type ParsedFileLinkRef,
} from "../shared/file-links";
import { formatFileSizeShort } from "../shared/formatters";
import { htmlToSafeMarkdown } from "../shared/html-preview";
import { MarkdownView } from "./markdown-view";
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

const DEFAULT_WINDOW_LINES = 300;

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
  navigation,
  theme,
  compact,
  onInsertToComposer,
}: FilePreviewModalProps) {
  const toast = useToast();
  const fetchPreview = useRpc(filePreviewRpc);
  const fetchPreviewRef = useRef(fetchPreview);
  const paseo = usePaseo();
  const paseoRef = useRef(paseo);
  useLayoutEffect(() => {
    fetchPreviewRef.current = fetchPreview;
    paseoRef.current = paseo;
  }, [fetchPreview, paseo]);

  const [navStack, setNavStack] = useState<PreviewNavFrame[]>([]);
  const [windowStartLine, setWindowStartLine] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [loading, setLoading] = useState(false);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [data, setData] = useState<FilePreviewResult | null>(null);
  const [rpcMatchedWorkspaceId, setRpcMatchedWorkspaceId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const normWorkspaceFolder = useMemo(
    () =>
      workspaceFolder && workspaceFolder !== "(workspaceless)"
        ? normalizeComparablePath(workspaceFolder)
        : "",
    [workspaceFolder],
  );
  const canOpenWorkspace = Boolean(open && normWorkspaceFolder && host?.id && navigation?.openWorkspace);
  const workspaceQuery = useMemo(
    () => ({
      hosts: canOpenWorkspace && host?.id ? [host.id] : [],
      where: (ws: PluginWorkspaceSnapshot) => {
        if (!canOpenWorkspace || !host?.id || ws.hostId !== host.id) return false;
        const dir = ws.directory || ws.projectRootPath || "";
        return Boolean(dir && normalizeComparablePath(dir) === normWorkspaceFolder);
      },
    }),
    [canOpenWorkspace, host?.id, normWorkspaceFolder],
  );
  const cachedMatchingWorkspaces = useWorkspaces(workspaceQuery);
  const cachedPaseoWorkspaceId = cachedMatchingWorkspaces[0]?.id ?? null;
  const matchedPaseoWorkspaceId = cachedPaseoWorkspaceId ?? rpcMatchedWorkspaceId;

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
      setNavStack([]);
      setWindowStartLine(null);
      setData(null);
      setLoading(false);
      setRpcError(null);
      return;
    }
    setData(null);
    setRpcError(null);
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
  }, [open, target?.raw, target?.path, target?.lineStart, target?.lineEnd, target?.displayLabel]);

  // Fallback to the host-bound Paseo SDK client (`paseo.workspaces.list()` -> `{ entries }`)
  // only when the cached `useWorkspaces()` snapshot has not populated a match yet.
  useEffect(() => {
    let cancelled = false;
    setRpcMatchedWorkspaceId(null);
    if (!canOpenWorkspace || cachedPaseoWorkspaceId) {
      return;
    }
    const wsApi = paseoRef.current?.workspaces;
    if (!wsApi || typeof wsApi.list !== "function") return;
    void wsApi
      .list()
      .then((res) => {
        if (cancelled) return;
        const entries = Array.isArray(res?.entries) ? res.entries : [];
        const found = entries.find((w) => {
          const dir = w?.workspaceDirectory || w?.projectRootPath || "";
          return Boolean(dir && normalizeComparablePath(dir) === normWorkspaceFolder);
        });
        if (found?.id) {
          setRpcMatchedWorkspaceId(found.id);
        }
      })
      .catch(() => {
        // Optional progressive enhancement; stay silent if host workspace listing is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [canOpenWorkspace, cachedPaseoWorkspaceId, normWorkspaceFolder]);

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

  const handleOpenWorkspace = useCallback(() => {
    if (!matchedPaseoWorkspaceId || !host?.id || !navigation?.openWorkspace) return;
    navigation.openWorkspace({ workspaceId: matchedPaseoWorkspaceId, serverId: host.id });
    onClose();
  }, [matchedPaseoWorkspaceId, host?.id, navigation, onClose]);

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

  const renderedMarkdown = useMemo(() => {
    if (!data?.content) return "";
    if (data.kind === "markdown") return data.content;
    if (data.kind === "html") return htmlToSafeMarkdown(data.content);
    return "";
  }, [data?.kind, data?.content]);

  const styles = useMemo(
    () => ({
      body: {
        flex: 1,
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
        paddingVertical: 1,
        paddingHorizontal: 4,
      },
      sourceLineHighlighted: {
        backgroundColor: theme.colors.surface2,
        borderLeftWidth: 3,
        borderLeftColor: theme.colors.accent,
        paddingLeft: 6,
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

  return (
    <Modal
      open={open}
      title={lineBadge ? `${title} (${lineBadge})` : title}
      icon={<Icon name={data?.kind === "directory" ? "Folder" : "FileText"} size={18} color={theme.colors.accent} />}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Modal.Content scrollable={false} style={styles.body}>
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
            <Text selectable style={styles.pathText} numberOfLines={2} testID="vsc-file-preview-path">
              {data?.displayPath || activeFrame?.rawPath || ""}
            </Text>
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

            {matchedPaseoWorkspaceId && host?.id && navigation?.openWorkspace ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-file-preview-open-ws"
                style={styles.actionBtn}
                onPress={handleOpenWorkspace}
              >
                <Icon name="ExternalLink" size={13} color={theme.colors.foregroundMuted} />
                <Text style={styles.actionBtnText}>打开工作区</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        <ScrollView contentContainerStyle={styles.scrollContent} testID="vsc-file-preview-scroll">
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
              <Image
                source={{ uri: data.imageDataUrl }}
                accessibilityLabel={data.fileName}
                style={{
                  width: "100%",
                  height: compact ? 280 : 420,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface2,
                }}
                resizeMode="contain"
              />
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
                compact={compact}
                onOpenFileLink={handleOpenInlineFileLink}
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
                }}
              >
                {sourceLines.length === 0 ? (
                  <Text style={[styles.stateBody, { padding: 10 }]}>(空文件)</Text>
                ) : (
                  sourceLines.map((row) => {
                    const isHl =
                      data.highlightStartLine !== null &&
                      row.lineNo >= data.highlightStartLine &&
                      row.lineNo <= (data.highlightEndLine ?? data.highlightStartLine);
                    return (
                      <View
                        key={row.lineNo}
                        testID={isHl ? `vsc-file-line-hl-${row.lineNo}` : undefined}
                        style={[styles.sourceLineRow, isHl ? styles.sourceLineHighlighted : null]}
                      >
                        <Text style={styles.lineNum}>{row.lineNo}</Text>
                        <Text selectable style={styles.lineText}>
                          {row.text}
                        </Text>
                      </View>
                    );
                  })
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
      </Modal.Content>
    </Modal>
  );
}
