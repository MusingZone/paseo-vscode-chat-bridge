import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import * as PaseoClientUi from "@getpaseo/plugin/client/ui";
import { Icon, Loading, Markdown, ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { Image, Platform, Pressable, Text, useWindowDimensions, View } from "react-native";
import {
  filePreviewRpc,
  previewPcFileRpc,
  type PcFileItem,
  type FilePreviewDirectoryEntry,
  type FilePreviewResult,
} from "../shared/contracts";
import {
  fileExtensionLower,
  fileBasenameCrossPlatform,
  formatLineRangeBadge,
  parseFileLinkTarget,
  resolveFileLinkPathFromBase,
  type ParsedFileLinkRef,
} from "../shared/file-links";
import { formatFileSizeShort } from "../shared/formatters";
import { htmlToSafeMarkdown } from "../shared/html-preview";
import { useBridgeTranslation } from "./i18n";
import { MarkdownView } from "./markdown-view";
import { useOperationToast as useToast } from "./operation-toast";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
  useOutputTextScrollFreeze,
} from "./selectable-output-text";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";
import {
  PC_HTML_LINK_BRIDGE,
  PC_HTML_LINK_MESSAGE_TYPE,
  WebHtmlFrame,
} from "./web";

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
  availableWidth?: number | null;
  listPaneCollapsed?: boolean | null;
  listPaneToggleDisabled?: boolean;
  onToggleListPane?: () => void;
  onInsertToComposer?: (snippet: string) => void;
  pcFile?: PcFileItem | null;
  pinnedPcPaths?: readonly string[];
  onTogglePcPin?: (path: string, pinned: boolean) => void;
  onOpenSourceChat?: (sessionUri: string) => void;
}

const DEFAULT_WINDOW_LINES = 120;
const DEFAULT_WINDOW_BYTES = 32 * 1024;
const PC_HTML_FRAME_CSP = { resourceDomains: [], connectDomains: [] };
const HIGHLIGHTABLE_CODE_EXTENSIONS = new Set([
  "astro", "bash", "c", "cc", "cjs", "cmake", "cpp", "cs", "css", "cxx",
  "dart", "diff", "dockerfile", "ex", "exs", "go", "gradle", "groovy", "h",
  "hcl", "hh", "hpp", "htm", "html", "hxx", "ini", "java", "js", "json",
  "jsx", "kt", "kts", "lua", "m", "md", "mdx", "mm", "mjs", "nix",
  "patch", "php", "pl", "pm", "properties", "proto", "ps1", "psd1", "psm1",
  "py", "r", "rb", "rs", "scala", "scss", "sh", "sql", "svelte", "swift",
  "tf", "tfvars", "toml", "ts", "tsx", "vue", "xml", "yaml", "yml", "zsh",
]);

export function sourceFenceLanguage(fileName: string, extension: string): string | null {
  const lowerName = fileName.trim().toLocaleLowerCase();
  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (lowerName === "cmakelists.txt") return "cmake";
  const lowerExtension = extension.trim().replace(/^\./, "").toLocaleLowerCase();
  return HIGHLIGHTABLE_CODE_EXTENSIONS.has(lowerExtension)
    ? lowerExtension
    : null;
}

export function markdownFenceForSource(
  source: string,
  fileName: string,
  extension: string,
): string | null {
  const language = sourceFenceLanguage(fileName, extension);
  if (!language) return null;
  let longestBacktickRun = 0;
  for (const match of source.matchAll(/`+/g)) {
    longestBacktickRun = Math.max(longestBacktickRun, match[0].length);
  }
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return `${fence}${language}\n${source.replace(/\n$/, "")}\n${fence}`;
}

type HtmlFrameComponent = ComponentType<{
  html: string;
  csp?: { resourceDomains: string[]; connectDomains: string[] };
  autoHeight?: { min: number; max: number } | false;
  height?: number;
  fill?: boolean;
  scrollEnabled?: boolean;
  onError?: (error: unknown) => void;
  onMessage?: (value: unknown) => void;
  testID?: string;
}>;

export function runtimeHtmlFrameComponent(
  moduleValue: Record<string, unknown> = PaseoClientUi as unknown as Record<string, unknown>,
): HtmlFrameComponent | null {
  const candidate = moduleValue.HtmlFrame;
  if (typeof candidate === "function") return candidate as HtmlFrameComponent;
  if (
    candidate &&
    typeof candidate === "object" &&
    (typeof (candidate as { render?: unknown }).render === "function" ||
      "$$typeof" in candidate)
  ) {
    return candidate as HtmlFrameComponent;
  }
  return null;
}

export function selectPcHtmlInitialMode(
  hasHtmlFrame: boolean,
): "raw" | "read" {
  return hasHtmlFrame ? "raw" : "read";
}

export function prepareHtmlForPcFrame(html: string): string {
  const inertHtml = html.replace(
    /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi,
    "",
  );
  const viewport = /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*>/i.test(inertHtml)
    ? ""
    : '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">';
  const documentDefaults =
    '<style data-pc-files-defaults="1">html{color-scheme:light;background-color:#fff;color:#000}</style>';
  const securityPolicy =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">';
  const css =
    '<style data-pc-files-frame="1">html,body{width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow-x:hidden}img,video,canvas{max-width:100%;height:auto}table{display:block;max-width:100%;overflow-x:auto}pre{max-width:100%;overflow-x:auto}body{overflow-wrap:anywhere}</style>';
  const addition = `${viewport}${css}`;
  const headAddition = `${securityPolicy}${documentDefaults}${viewport}${css}`;
  const withLinkBridge = (value: string) =>
    /<\/body\b/i.test(value)
      ? value.replace(/<\/body\b[^>]*>/i, (bodyClose) => `${PC_HTML_LINK_BRIDGE}${bodyClose}`)
      : `${value}${PC_HTML_LINK_BRIDGE}`;
  if (/<head\b[^>]*>/i.test(inertHtml)) {
    return withLinkBridge(
      inertHtml.replace(/<head\b[^>]*>/i, (head) => `${head}${headAddition}`),
    );
  }
  if (/<html\b[^>]*>/i.test(inertHtml)) {
    return withLinkBridge(
      inertHtml.replace(
        /<html\b[^>]*>/i,
        (tag) => `${tag}<head>${securityPolicy}${documentDefaults}${addition}</head>`,
      ),
    );
  }
  return `<!doctype html><html><head>${securityPolicy}${documentDefaults}${addition}</head><body>${inertHtml}${PC_HTML_LINK_BRIDGE}</body></html>`;
}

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
  availableWidth = null,
  listPaneCollapsed = null,
  listPaneToggleDisabled = false,
  onToggleListPane,
  onInsertToComposer,
  pcFile = null,
  pinnedPcPaths = [],
  onTogglePcPin,
  onOpenSourceChat,
}: FilePreviewModalProps) {
  const toast = useToast();
  const { t } = useBridgeTranslation();
  const { width: windowWidth } = useWindowDimensions();
  const fetchPreview = useRpc(filePreviewRpc);
  const fetchPcPreview = useRpc(previewPcFileRpc);
  const fetchPreviewRef = useRef(fetchPreview);
  const fetchPcPreviewRef = useRef(fetchPcPreview);
  useLayoutEffect(() => {
    fetchPreviewRef.current = fetchPreview;
    fetchPcPreviewRef.current = fetchPcPreview;
  }, [fetchPreview, fetchPcPreview]);

  const [navStack, setNavStack] = useState<PreviewNavFrame[]>([]);
  const [windowStartLine, setWindowStartLine] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const HostHtmlFrame = useMemo(() => runtimeHtmlFrameComponent(), []);
  const HtmlFrame = useMemo(
    () => Platform.OS === "web"
      ? WebHtmlFrame as HtmlFrameComponent
      : HostHtmlFrame,
    [HostHtmlFrame],
  );
  const [pcHtmlMode, setPcHtmlMode] = useState<"raw" | "read">(
    selectPcHtmlInitialMode(HtmlFrame !== null),
  );
  const [pcModeMenuOpen, setPcModeMenuOpen] = useState(false);
  const [confirmSensitive, setConfirmSensitive] = useState(false);
  const [readerMode, setReaderMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [imageRenderError, setImageRenderError] = useState<string | null>(null);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [imageViewportWidth, setImageViewportWidth] = useState(0);
  const [frameReloadNonce, setFrameReloadNonce] = useState(0);
  const [sourcePresentation, setSourcePresentation] = useState<
    "highlighted" | "plain"
  >("highlighted");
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
  const effectiveFrameWidth = Math.max(
    1,
    Math.round(
      availableWidth && availableWidth > 0
        ? availableWidth
        : windowWidth > 0
          ? windowWidth
          : compact
            ? 390
            : 844,
    ),
  );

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
      setImageRenderError(null);
      setImageLoaded(false);
      setImageViewportWidth(0);
      setReaderMode(false);
      setSourcePresentation("highlighted");
      setConfirmSensitive(false);
      setPcModeMenuOpen(false);
      return;
    }
    setData(null);
    setRpcError(null);
    setImageRenderError(null);
    setImageLoaded(false);
    setImageViewportWidth(0);
    setReaderMode(false);
    setConfirmSensitive(false);
    setPcModeMenuOpen(false);
    setPcHtmlMode(selectPcHtmlInitialMode(HtmlFrame !== null));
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
    setSourcePresentation(
      target.lineStart !== null && target.lineStart !== undefined
        ? "plain"
        : "highlighted",
    );
    setFrameReloadNonce(0);
  }, [
    open,
    target?.raw,
    target?.path,
    target?.lineStart,
    target?.lineEnd,
    target?.displayLabel,
    pcFile?.path,
    HtmlFrame,
    resetOutputScrollFreeze,
  ]);

  const loadPreview = useCallback(
    (frame: PreviewNavFrame, explicitStartLine: number | null) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setData(null);
      setLoading(true);
      setRpcError(null);
      setImageRenderError(null);
      setImageLoaded(false);
      setImageViewportWidth(0);
      if (frame.lineStart !== null) {
        setSourcePresentation("plain");
      } else if (explicitStartLine === null) {
        setSourcePresentation("highlighted");
      }
      const request = pcFile
        ? fetchPcPreviewRef.current({
            path: frame.rawPath,
            confirmSensitive,
            windowStartLine: explicitStartLine,
            maxLines: 2000,
            maxBytes: 1_048_576,
          })
        : fetchPreviewRef.current({
            sessionUri,
            chatUri,
            rawPath: frame.rawPath,
            lineStart: frame.lineStart,
            lineEnd: frame.lineEnd,
            windowStartLine: explicitStartLine,
            maxLines:
              fileExtensionLower(frame.rawPath) === "html" ||
              fileExtensionLower(frame.rawPath) === "htm" ||
              fileExtensionLower(frame.rawPath) === "xhtml"
                ? 2_000
                : DEFAULT_WINDOW_LINES,
            maxBytes:
              fileExtensionLower(frame.rawPath) === "html" ||
              fileExtensionLower(frame.rawPath) === "htm" ||
              fileExtensionLower(frame.rawPath) === "xhtml"
                ? 1_048_576
                : DEFAULT_WINDOW_BYTES,
            workspaceHint: workspaceFolder,
            allowExternalAbsolute: true,
          });
      void request
        .then((res) => {
          if (requestSeqRef.current !== seq) return;
          setData(res);
          setLoading(false);
          if (res.kind === "image") {
            setViewMode("preview");
          } else if (res.kind !== "markdown" && res.kind !== "html") {
            setViewMode("source");
          } else if (!pcFile && explicitStartLine === null) {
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
    [sessionUri, chatUri, workspaceFolder, pcFile, confirmSensitive],
  );

  useEffect(() => {
    if (!open || !activeFrame) return;
    loadPreview(activeFrame, windowStartLine);
  }, [
    open,
    activeFrame?.rawPath,
    activeFrame?.lineStart,
    activeFrame?.lineEnd,
    windowStartLine,
    frameReloadNonce,
    loadPreview,
  ]);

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

  const handleHtmlFrameMessage = useCallback(
    (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const record = message as {
        type?: unknown;
        href?: unknown;
        label?: unknown;
      };
      if (
        record.type !== PC_HTML_LINK_MESSAGE_TYPE ||
        typeof record.href !== "string"
      ) {
        return;
      }
      const href = record.href.trim();
      if (!href || href.startsWith("#")) return;
      if (/^https?:\/\//i.test(href)) {
        void openExternalUrl(href).catch(() => {
          toast.error("无法打开外部链接");
        });
        return;
      }
      const ref = parseFileLinkTarget(href, { explicitLink: true });
      if (!ref) {
        toast.show("此链接类型无法在安全预览中打开。", { variant: "info" });
        return;
      }
      const relativeToCurrent =
        !ref.isAbsolute && !ref.isHomeRelative && data?.resolvedPath
          ? resolveFileLinkPathFromBase(data.resolvedPath, ref.path)
          : null;
      const targetPath = relativeToCurrent || ref.path;
      const sameDocument =
        data?.resolvedPath &&
        data.resolvedPath.replaceAll("\\", "/").toLowerCase() ===
          targetPath.replaceAll("\\", "/").toLowerCase();
      if (sameDocument) {
        setFrameReloadNonce((value) => value + 1);
        return;
      }
      handleOpenInlineFileLink(ref);
    },
    [data?.resolvedPath, handleOpenInlineFileLink, toast],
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
  const highlightedSourceFence = useMemo(
    () =>
      data
        ? markdownFenceForSource(sourceText, data.fileName, data.extension)
        : null,
    [data, sourceText],
  );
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
  const preparedHtml = useMemo(
    () => (data?.kind === "html" && data.content ? prepareHtmlForPcFrame(data.content) : ""),
    [data?.kind, data?.content],
  );
  const activePcPath = data?.resolvedPath ?? activeFrame?.rawPath ?? pcFile?.path ?? "";
  const activePcPinned = useMemo(() => {
    const comparable = activePcPath.replaceAll("\\", "/").toLowerCase();
    return pinnedPcPaths.some((p) => p.replaceAll("\\", "/").toLowerCase() === comparable);
  }, [activePcPath, pinnedPcPaths]);
  const handleSelectPcVersion = useCallback((versionPath: string) => {
    setWindowStartLine(null);
    setConfirmSensitive(false);
    setNavStack([
      {
        rawPath: versionPath,
        displayLabel: fileBasenameCrossPlatform(versionPath),
        lineStart: null,
        lineEnd: null,
      },
    ]);
  }, []);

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
        width: "100%" as const,
        minWidth: 0,
        overflow: "hidden" as const,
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
      listToggleBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 9,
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
        minHeight: MIN_TOUCH_TARGET,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      pathText: {
        flex: 1,
        minWidth: 0,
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
      readerFooter: {
        minHeight: 48,
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 7,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 3,
      },
      readerFooterPath: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 10.5,
      },
      versionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      versionPill: {
        minHeight: 34,
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      modeTrigger: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 8,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexShrink: 0,
        gap: 3,
      },
      modeMenu: {
        alignSelf: "flex-start" as const,
        minWidth: 150,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden" as const,
      },
      modeOption: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 12,
      },
    }),
    [theme, compact],
  );

  const canLoadPrev = Boolean(data?.ok && data.startLine && data.startLine > 1);
  const canLoadNext = Boolean(
    data?.ok && data.endLine && data.totalLines && data.endLine < data.totalLines,
  );
  const pcImmersive = Boolean(pcFile && readerMode);
  const showListPaneToggle =
    !compact && onToggleListPane && listPaneCollapsed !== null;
  const renderListPaneToggle = (floating: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        listPaneToggleDisabled
          ? "当前宽度不足以展开对话列表"
          : listPaneCollapsed
            ? "展开对话列表"
            : "收起对话列表"
      }
      accessibilityState={{
        expanded: !listPaneCollapsed,
        disabled: listPaneToggleDisabled,
      }}
      testID={
        listPaneCollapsed
          ? "vsc-file-preview-list-expand"
          : "vsc-file-preview-list-collapse"
      }
      disabled={listPaneToggleDisabled}
      style={[
        styles.listToggleBtn,
        floating
          ? {
              position: "absolute",
              top: 10,
              left: 10,
              zIndex: 12,
              elevation: 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }
          : null,
        listPaneToggleDisabled ? { opacity: 0.5 } : null,
      ]}
      onPress={onToggleListPane}
    >
      <Icon
        name={listPaneCollapsed ? "ChevronRight" : "ChevronLeft"}
        size={18}
        color={theme.colors.foreground}
      />
    </Pressable>
  );

  if (!open) return null;

  // A full-screen layer instead of the host Modal: on phones that Modal is a gorhom bottom sheet
  // (65%/90% snaps, pan-down-to-close) whose pan gesture steals vertical drags from the content
  // scroll and collapses the sheet; plugins cannot configure its snaps or gestures.
  return (
    <View style={styles.overlay} accessibilityViewIsModal testID="vsc-file-preview-overlay">
      {!pcImmersive ? <View style={styles.titleBar} testID="vsc-file-preview-titlebar">
        {showListPaneToggle ? renderListPaneToggle(false) : null}
        <Icon name={data?.kind === "directory" ? "Folder" : "FileText"} size={18} color={theme.colors.accent} />
        <Text style={styles.titleText} numberOfLines={1} accessibilityRole="header">
          {lineBadge ? `${title} (${lineBadge})` : title}
        </Text>
        {pcFile ? (
          <>
            {data?.ok && data.kind !== "directory" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("files.enterFullscreen")}
                testID="vsc-pc-file-fullscreen"
                style={styles.closeBtn}
                onPress={() => {
                  setPcModeMenuOpen(false);
                  setReaderMode(true);
                }}
              >
                <Icon name="Maximize2" size={18} color={theme.colors.foreground} />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新文件"
              testID="vsc-pc-file-refresh"
              hitSlop={8}
              style={styles.closeBtn}
              onPress={() => {
                setConfirmSensitive(false);
                if (activeFrame) loadPreview(activeFrame, windowStartLine);
              }}
            >
              <Icon name="RefreshCw" size={18} color={theme.colors.foreground} />
            </Pressable>
            {onTogglePcPin ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={activePcPinned ? "取消置顶文件" : "置顶文件"}
                accessibilityState={{ selected: activePcPinned }}
                testID="vsc-pc-file-pin"
                hitSlop={8}
                style={styles.closeBtn}
                onPress={() => onTogglePcPin(activePcPath, !activePcPinned)}
              >
                <Icon
                  name={activePcPinned ? "Star" : "StarOff"}
                  size={18}
                  color={activePcPinned ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              </Pressable>
            ) : null}
          </>
        ) : null}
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
      </View> : null}
      {pcImmersive && showListPaneToggle ? renderListPaneToggle(true) : null}
      <View style={styles.body}>
        {!readerMode ? (
        <View style={styles.metaBox} testID="vsc-file-preview-header">
          <View style={styles.pathRow} testID="vsc-file-preview-path-row">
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
            {data?.ok && data.kind === "html" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("files.previewMode")}
                accessibilityState={{ expanded: pcModeMenuOpen }}
                testID="vsc-pc-file-mode-trigger"
                style={styles.modeTrigger}
                onPress={() => setPcModeMenuOpen((value) => !value)}
              >
                <Text style={styles.badgeText} numberOfLines={1}>
                  {viewMode === "source"
                    ? t("files.modeSource")
                    : pcHtmlMode === "raw"
                      ? t("files.modeOriginal")
                      : t("files.modeReading")}
                </Text>
                <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          {data?.ok && data.kind === "html" && pcModeMenuOpen ? (
            <View style={styles.modeMenu} testID="vsc-pc-file-mode-control">
              {([
                ...(HtmlFrame ? [{ key: "raw" as const, label: t("files.modeOriginal") }] : []),
                { key: "read" as const, label: t("files.modeReading") },
                { key: "source" as const, label: t("files.modeSource") },
              ]).map(({ key, label }) => {
                const selected =
                  key === "source"
                    ? viewMode === "source"
                    : viewMode === "preview" && pcHtmlMode === key;
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    testID={`vsc-pc-file-mode-${key}`}
                    style={styles.modeOption}
                    onPress={() => {
                      if (key === "source") setViewMode("source");
                      else {
                        setViewMode("preview");
                        setPcHtmlMode(key);
                      }
                      setPcModeMenuOpen(false);
                    }}
                  >
                    <Text style={styles.actionBtnText}>{label}</Text>
                    {selected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {pcFile?.versions && pcFile.versions.length > 1 ? (
            <View style={styles.versionRow} testID="vsc-pc-file-versions">
              {pcFile.versions.map((version) => {
                const selected =
                  version.path.replaceAll("\\", "/").toLowerCase() ===
                  activePcPath.replaceAll("\\", "/").toLowerCase();
                return (
                  <Pressable
                    key={version.path}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    testID={`vsc-pc-file-version-${version.versionLabel}`}
                    style={[
                      styles.versionPill,
                      selected ? { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 } : null,
                    ]}
                    onPress={() => handleSelectPcVersion(version.path)}
                  >
                    <Text
                      style={[
                        styles.actionBtnText,
                        selected ? { color: theme.colors.accent } : null,
                      ]}
                    >
                      {version.versionLabel}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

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
            {data?.ok && data.kind === "image" && data.imageOptimized ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>已为手机优化</Text>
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

          {!pcFile ? (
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
          ) : null}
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
            pcImmersive
              ? { flexGrow: 1, padding: compact ? 12 : 16 }
              : readerMode
              ? { flexGrow: 1, padding: compact ? 14 : 28, paddingTop: compact ? 64 : 72 }
              : styles.scrollContent
          }
          testID="vsc-file-preview-scroll"
        >
          {readerMode && !pcFile ? (
            <Pressable
              accessibilityRole="button"
              testID="vsc-file-preview-exit-fullscreen"
              style={{
                position: "absolute",
                top: 10,
                right: 10,
                zIndex: 10,
                minHeight: MIN_TOUCH_TARGET,
                borderRadius: MIN_TOUCH_TARGET / 2,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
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
          ) : !data ? null : data.requiresSensitiveConfirmation ? (
            <View style={[styles.stateBox, { borderColor: theme.colors.statusWarning }]}
              testID="vsc-pc-file-sensitive-confirm">
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Icon name="ShieldAlert" size={18} color={theme.colors.statusWarning} />
                <Text style={styles.stateTitle}>可能包含凭据或密钥</Text>
              </View>
              <Text style={styles.stateBody}>
                该文件路径被识别为凭据/密钥类。仅当你确认时才会读取并显示内容；文件内容不会写入日志。
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="确认显示敏感文件内容"
                testID="vsc-pc-file-sensitive-confirm-action"
                style={[styles.actionBtn, { borderColor: theme.colors.statusWarning }]}
                onPress={() => setConfirmSensitive(true)}
              >
                <Icon name="Eye" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.actionBtnText, { color: theme.colors.statusWarning }]}>
                  确认显示
                </Text>
              </Pressable>
            </View>
          ) : !data.ok || data.kind === "binary" || data.kind === "too_large" ? (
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
          ) : data.kind === "image" ? (
            <View
              style={{ width: "100%", gap: 10, alignItems: "stretch" }}
              testID="vsc-file-preview-image"
              onLayout={(event) => {
                const width = Math.floor(event.nativeEvent.layout.width);
                if (width > 0 && width !== imageViewportWidth) {
                  setImageViewportWidth(width);
                }
              }}
            >
              {!data.imageDataUrl ? (
                <View style={styles.stateBox} testID="vsc-file-preview-image-unavailable">
                  <Text style={styles.stateTitle}>图片没有可显示的数据</Text>
                  <Text style={styles.stateBody}>{data.error || "请重新读取该文件。"}</Text>
                </View>
              ) : imageRenderError ? (
                <View style={styles.stateBox} testID="vsc-file-preview-image-error">
                  <Text style={[styles.stateTitle, { color: theme.colors.statusDanger }]}>
                    手机无法解码这张图片
                  </Text>
                  <Text style={styles.stateBody}>
                    已保留文件路径。请重试，或将原图另存为 JPEG、PNG、WebP 后再次打开。
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-file-preview-image-retry"
                    style={styles.actionBtn}
                    onPress={() => activeFrame && loadPreview(activeFrame, windowStartLine)}
                  >
                    <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                    <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>重新读取</Text>
                  </Pressable>
                </View>
              ) : (
                <ScrollView
                  minimumZoomScale={1}
                  maximumZoomScale={5}
                  bouncesZoom
                  nestedScrollEnabled
                  testID="vsc-file-preview-image-zoom"
                  style={{
                    width: imageViewportWidth > 0 ? imageViewportWidth : "100%",
                    alignSelf: "stretch",
                    minHeight: readerMode ? 560 : compact ? 300 : 440,
                  }}
                  contentContainerStyle={{
                    width: imageViewportWidth > 0 ? imageViewportWidth : "100%",
                    alignItems: "center",
                    justifyContent: "center",
                    minHeight: readerMode ? 560 : compact ? 300 : 440,
                  }}
                >
                  <View
                    style={{
                      width: imageViewportWidth > 0 ? imageViewportWidth : "100%",
                      alignSelf: "stretch",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {!imageLoaded ? (
                      <View
                        style={{ position: "absolute", zIndex: 1, alignItems: "center", gap: 8 }}
                        testID="vsc-file-preview-image-loading"
                      >
                        <Loading />
                        <Text style={styles.stateBody}>正在解码图片…</Text>
                      </View>
                    ) : null}
                    <Image
                      source={{ uri: data.imageDataUrl }}
                      accessibilityLabel={data.fileName}
                      testID="vsc-file-preview-image-render"
                      style={{
                        width: imageViewportWidth > 0 ? imageViewportWidth : "100%",
                        height: readerMode ? 620 : compact ? 280 : 420,
                        borderRadius: readerMode ? 0 : 10,
                        backgroundColor: theme.colors.surface2,
                      }}
                      resizeMode="contain"
                      onLoadStart={() => {
                        setImageLoaded(false);
                        setImageRenderError(null);
                      }}
                      onLoad={() => setImageLoaded(true)}
                      onError={() => setImageRenderError("IMAGE_DECODE_FAILED")}
                    />
                  </View>
                </ScrollView>
              )}
            </View>
          ) : data.kind === "html" &&
            viewMode === "preview" &&
            pcHtmlMode === "raw" &&
            HtmlFrame ? (
            <View
              style={{
                width: "100%",
                alignSelf: "stretch",
                minHeight: 520,
                minWidth: 0,
                gap: 8,
                overflow: "hidden",
                backgroundColor: "#fff",
              }}
              testID="vsc-pc-file-html-frame"
            >
              <HtmlFrame
                key={`${activeFrame?.rawPath ?? ""}:${effectiveFrameWidth}:${frameReloadNonce}`}
                html={preparedHtml}
                csp={PC_HTML_FRAME_CSP}
                autoHeight={{ min: 80, max: 1400 }}
                height={620}
                scrollEnabled
                testID="vsc-pc-file-html-document"
                onMessage={handleHtmlFrameMessage}
                onError={(err) => {
                  const event = err && typeof err === "object" ? err as { type?: unknown; message?: unknown } : null;
                  const message = typeof event?.message === "string" ? event.message : err instanceof Error ? err.message : String(err);
                  if (event?.type === "navigation") return;
                  toast.error(t("files.originalError", { message }));
                  if (event?.type === "load") {
                    setPcHtmlMode("read");
                  }
                }}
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
              {highlightedSourceFence ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-file-preview-source-presentation"
                  style={[styles.actionBtn, styles.actionBtnActive, { alignSelf: "flex-start" }]}
                  onPress={() =>
                    setSourcePresentation((current) =>
                      current === "highlighted" ? "plain" : "highlighted",
                    )
                  }
                >
                  <Icon
                    name={sourcePresentation === "highlighted" ? "AlignLeft" : "Sparkles"}
                    size={14}
                    color={theme.colors.accent}
                  />
                  <Text style={[styles.actionBtnText, { color: theme.colors.accent }]}>
                    {sourcePresentation === "highlighted"
                      ? "切换纯源码"
                      : "语法高亮（Paseo）"}
                  </Text>
                </Pressable>
              ) : null}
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

              {highlightedSourceFence && sourcePresentation === "highlighted" ? (
                <View
                  style={{
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    padding: 8,
                    overflow: "hidden",
                  }}
                  testID="vsc-file-preview-syntax-highlight"
                >
                  <Markdown>{highlightedSourceFence}</Markdown>
                </View>
              ) : (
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
              )}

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
        {pcImmersive ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("files.exitFullscreen")}
            testID="vsc-pc-file-exit-fullscreen"
            style={{
              position: "absolute",
              top: 10,
              right: 10,
              zIndex: 10,
              elevation: 10,
              minWidth: MIN_TOUCH_TARGET,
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
          </Pressable>
        ) : null}
      </View>
      {pcFile && !pcImmersive ? (
        <View style={styles.readerFooter} testID="vsc-pc-file-footer">
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, alignItems: "center" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {typeof data?.sizeBytes === "number" ? formatFileSizeShort(data.sizeBytes) : "—"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>·</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {data?.modifiedAt ? data.modifiedAt.replace("T", " ").slice(0, 16) : "—"}
            </Text>
            {pcFile.sessionUri && pcFile.sessionTitle && onOpenSourceChat ? (
              <>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>·</Text>
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`打开来源对话 ${pcFile.sessionTitle}`}
                  onPress={() => onOpenSourceChat(pcFile.sessionUri!)}
                >
                  <Text
                    style={{ color: theme.colors.accent, fontSize: 11 }}
                    numberOfLines={1}
                  >
                    {pcFile.sessionTitle}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </View>
          <Text style={styles.readerFooterPath} numberOfLines={2}>
            {activePcPath}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
