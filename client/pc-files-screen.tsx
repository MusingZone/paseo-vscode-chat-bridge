import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  listPcDirectoryRpc,
  listPcFilesRpc,
  resolvePcPathRpc,
  saveUiStateRpc,
  type PcDirectoryEntry,
  type PcFileItem,
  type PcFilesListResult,
} from "../shared/contracts";
import type { ParsedFileLinkRef } from "../shared/file-links";
import { formatFileSizeShort } from "../shared/formatters";
import { FilePreviewModal } from "./file-preview-modal";
import { useBridgeTranslation } from "./i18n";
import { ImeSafeTextInput, type ImeSafeTextInputHandle } from "./ime-text-input";
import { useOperationToast as useToast } from "./operation-toast";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

let pcFilesChatOpener: ((sessionUri: string) => void) | null = null;

export function setPcFilesChatOpener(
  opener: ((sessionUri: string) => void) | null,
): () => void {
  const previous = pcFilesChatOpener;
  pcFilesChatOpener = opener;
  return () => {
    if (pcFilesChatOpener === opener) pcFilesChatOpener = previous;
  };
}

export function looksLikePcPathInput(value: string): boolean {
  const trimmed = value.trim();
  return (
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("/") ||
    /^file:\/\/\//i.test(trimmed) ||
    /%[^%]+%/.test(trimmed) ||
    /^["'][^"']*[\\/][^"']*["']$/.test(trimmed)
  );
}

function fuzzyContains(value: string, query: string): boolean {
  const target = value.toLocaleLowerCase();
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  if (target.includes(needle)) return true;
  if (needle.length < 8) return false;
  let cursor = 0;
  for (const char of needle) {
    cursor = target.indexOf(char, cursor);
    if (cursor < 0) return false;
    cursor += 1;
  }
  return true;
}

function pcFileExtensionAliases(item: PcFileItem): string[] {
  const extension = item.extension.trim().toLocaleLowerCase();
  const aliases =
    extension === "htm" || extension === "xhtml"
      ? ["html", extension]
      : extension === "jpeg" || extension === "jpg"
        ? ["jpg", "jpeg", "image"]
        : extension
          ? [extension]
          : [];
  return [...new Set(aliases)];
}

function pcFileSearchText(item: PcFileItem): string {
  const extensionAliases = pcFileExtensionAliases(item).join(" ");
  const extension = item.extension.trim().toLocaleLowerCase();
  return [
    item.foldedName,
    item.name,
    item.path,
    item.sessionTitle ?? "",
    extensionAliases,
    extension ? `.${extension}` : "",
  ].join(" ");
}

function pcFileMatchesQuery(item: PcFileItem, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase().replace(/^\./, "");
  if (!needle) return true;
  const target = pcFileSearchText(item).toLocaleLowerCase();
  if (needle.length < 8 && /^[\p{L}\p{N}]+$/u.test(needle)) {
    if (pcFileExtensionAliases(item).includes(needle)) return true;
    return target
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .some((token) => token.startsWith(needle));
  }
  return fuzzyContains(target, needle);
}

const CHAT_FILE_PAGE_SIZE = 50;
const GLOBAL_FILE_PAGE_SIZE = 80;

type ChatFileKind = "all" | "document" | "data" | "image" | "code" | "other";
type ChatFileSort = "document-first" | "recent";

const CHAT_FILE_KIND_ORDER: readonly ChatFileKind[] = [
  "all",
  "document",
  "data",
  "image",
  "code",
  "other",
];

function chatFileKindLabel(
  kind: ChatFileKind,
  labels: Record<ChatFileKind, string>,
): string {
  return labels[kind];
}

const DOCUMENT_EXTENSIONS = new Set([
  "md", "markdown", "mdx", "txt", "rtf", "pdf", "doc", "docx", "ppt",
  "pptx", "odt", "odp", "html", "htm", "xhtml",
]);
const DATA_EXTENSIONS = new Set([
  "csv", "tsv", "json", "jsonl", "jsonc", "xml", "yaml", "yml", "toml",
  "ini", "cfg", "conf", "properties", "log", "sql", "xls", "xlsx",
  "ods", "parquet",
]);
const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "svg",
  "tif", "tiff", "avif",
]);
const CODE_EXTENSIONS = new Set([
  "asm", "astro", "bash", "bat", "c", "cc", "cjs", "cmake", "cpp", "cs",
  "cxx", "dart", "diff", "dockerfile", "ex", "exs", "go", "gradle",
  "groovy", "h", "hcl", "hh", "hpp", "hxx", "java", "js", "jsx", "kt",
  "kts", "lua", "m", "mjs", "mm", "nix", "patch", "php", "pl", "pm",
  "ps1", "psd1", "psm1", "py", "r", "rb", "rs", "scala", "scss", "sh",
  "svelte", "swift", "tf", "tfvars", "ts", "tsx", "vue", "zsh",
]);

export function classifyChatFileKind(item: Pick<PcFileItem, "extension" | "name">): ChatFileKind {
  const extension = item.extension.trim().replace(/^\./, "").toLocaleLowerCase();
  const lowerName = item.name.trim().toLocaleLowerCase();
  if (
    /^(?:readme|license|licence|notice|changelog|contributing|authors|code_of_conduct)(?:\.|$)/.test(
      lowerName,
    )
  ) {
    return "document";
  }
  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) {
    return "code";
  }
  if (lowerName === "cmakelists.txt") return "code";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "document";
  if (DATA_EXTENSIONS.has(extension)) return "data";
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  return "other";
}

function chatFileKindRank(kind: ChatFileKind): number {
  return kind === "document"
    ? 0
    : kind === "data"
      ? 1
      : kind === "image"
        ? 2
        : kind === "code"
          ? 3
          : 4;
}

export function sortChatFiles(
  items: readonly PcFileItem[],
  sort: ChatFileSort,
): PcFileItem[] {
  return items.slice().sort((left, right) => {
    if (sort === "document-first") {
      const typeDelta =
        chatFileKindRank(classifyChatFileKind(left)) -
        chatFileKindRank(classifyChatFileKind(right));
      if (typeDelta !== 0) return typeDelta;
    }
    return (
      (Date.parse(right.modifiedAt) || 0) -
      (Date.parse(left.modifiedAt) || 0)
    );
  });
}

export function pcItemToPreviewTarget(item: PcFileItem): ParsedFileLinkRef {
  return {
    raw: item.path,
    displayLabel: item.name,
    path: item.path,
    lineStart: null,
    lineEnd: null,
    isAbsolute: /^[A-Za-z]:[\\/]/.test(item.path) || item.path.startsWith("\\\\") || item.path.startsWith("/"),
    isFileUrl: /^file:\/\//i.test(item.path),
    isHomeRelative: item.path.startsWith("~"),
    sourceType: "bare",
  };
}

function itemFromDirectoryEntry(entry: PcDirectoryEntry): PcFileItem {
  const dot = entry.name.lastIndexOf(".");
  const extension = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : "";
  return {
    path: entry.path,
    name: entry.name,
    foldedName: entry.name,
    extension,
    sizeBytes: entry.sizeBytes ?? 0,
    modifiedAt: entry.modifiedAt ?? new Date(0).toISOString(),
    sensitive: entry.sensitive,
    source: "recent_open",
    sessionUri: null,
    sessionTitle: null,
  };
}

function dedupePcItems(items: readonly PcFileItem[]): PcFileItem[] {
  const seen = new Set<string>();
  const out: PcFileItem[] = [];
  for (const item of items) {
    const key = item.path.replaceAll("\\", "/").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function extensionLabel(item: PcFileItem): string {
  if (item.extension) return item.extension.slice(0, 5).toUpperCase();
  return "FILE";
}

function PcFileRow({
  item,
  theme,
  compact,
  onPress,
  disabled = false,
}: {
  item: PcFileItem;
  theme: PluginTheme;
  compact: boolean;
  onPress: (item: PcFileItem) => void;
  disabled?: boolean;
}) {
  const { t } = useBridgeTranslation();
  const versionText = item.versions?.length
    ? `${item.versions.map((version) => version.versionLabel).reverse().join("–")}`
    : "";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`预览 ${item.foldedName}`}
      accessibilityState={{ disabled }}
      testID={`vsc-pc-file-row-${item.name}`}
      disabled={disabled}
      style={{
        minHeight: MIN_TOUCH_TARGET + 8,
        paddingHorizontal: compact ? 11 : 13,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        opacity: disabled ? 0.58 : 1,
      }}
      onPress={() => onPress(item)}
    >
      <View
        style={{
          width: 38,
          height: 38,
          borderRadius: 10,
          backgroundColor: theme.colors.surface2,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "700" }}>
          {extensionLabel(item)}
        </Text>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
          {item.foldedName}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }} numberOfLines={1}>
          {formatFileSizeShort(item.sizeBytes)} · {item.modifiedAt.replace("T", " ").slice(0, 16)}
          {item.sensitive ? ` · ${t("files.sensitiveBadge")}` : ""}
        </Text>
      </View>
      {versionText ? (
        <View
          style={{
            borderRadius: 999,
            paddingHorizontal: 8,
            paddingVertical: 3,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 10.5, fontWeight: "700" }}>
            {versionText}
          </Text>
        </View>
      ) : (
        <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

function sectionHeader(label: string, theme: PluginTheme) {
  return (
    <Text
      style={{
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "700",
        marginHorizontal: 4,
        marginTop: 12,
        marginBottom: 7,
      }}
    >
      {label}
    </Text>
  );
}

function cardStyle(theme: PluginTheme) {
  return {
    borderRadius: 13,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden" as const,
  };
}

function breadcrumbParts(targetPath: string): Array<{ label: string; path: string }> {
  const slash = targetPath.replaceAll("\\", "/");
  const match = /^([A-Za-z]:)\/?(.*)$/.exec(slash);
  if (match) {
    const parts = match[2].split("/").filter(Boolean);
    let current = `${match[1]}\\`;
    const out = [{ label: match[1], path: current }];
    for (const part of parts) {
      current = current.endsWith("\\") ? `${current}${part}` : `${current}\\${part}`;
      out.push({ label: part, path: current });
    }
    return out;
  }
  const parts = slash.split("/").filter(Boolean);
  let current = slash.startsWith("//") ? "\\\\" : "/";
  const out: Array<{ label: string; path: string }> = [
    { label: slash.startsWith("//") ? "UNC" : "/", path: current },
  ];
  for (const part of parts) {
    current = current.endsWith("/") || current.endsWith("\\")
      ? `${current}${part}`
      : `${current}/${part}`;
    out.push({ label: part, path: current });
  }
  return out;
}

export function PcChatFilesSheet({
  open,
  result,
  theme,
  compact,
  query: controlledQuery,
  onQueryChange,
  searching = false,
  serverSearch = false,
  keyboardVisible = false,
  keyboardHeight = 0,
  onClose,
  onOpen,
}: {
  open: boolean;
  result: PcFilesListResult | null;
  theme: PluginTheme;
  compact: boolean;
  query?: string;
  onQueryChange?: (value: string) => void;
  searching?: boolean;
  serverSearch?: boolean;
  keyboardVisible?: boolean;
  keyboardHeight?: number;
  onClose: () => void;
  onOpen: (item: PcFileItem) => void;
}) {
  const { t } = useBridgeTranslation();
  const chatFileKindLabels = useMemo<Record<ChatFileKind, string>>(
    () => ({
      all: t("files.kindAll"),
      document: t("files.kindDocument"),
      data: t("files.kindData"),
      image: t("files.kindImage"),
      code: t("files.kindCode"),
      other: t("files.kindOther"),
    }),
    [t],
  );
  const [localQuery, setLocalQuery] = useState("");
  const query = controlledQuery ?? localQuery;
  const setQuery = onQueryChange ?? setLocalQuery;
  const searchInputRef = useRef<ImeSafeTextInputHandle>(null);
  const [overlayHeight, setOverlayHeight] = useState(0);
  const { height: windowHeight } = useWindowDimensions();
  const effectiveOverlayHeight =
    overlayHeight > 0
      ? overlayHeight
      : windowHeight > 0
        ? windowHeight
        : 844;
  const keyboardInset =
    keyboardVisible && keyboardHeight > 0
      ? Math.min(Math.max(Math.round(keyboardHeight), 0), Math.max(0, effectiveOverlayHeight - 64))
      : 0;
  const availableSheetHeight = Math.max(64, effectiveOverlayHeight - keyboardInset - 8);
  const compactKeyboardChrome = keyboardVisible && availableSheetHeight < 360;
  const sheetMaxHeight =
    keyboardVisible
      ? availableSheetHeight
      : Math.round(effectiveOverlayHeight * 0.78);
  const [visibleLimit, setVisibleLimit] = useState(CHAT_FILE_PAGE_SIZE);
  const [kind, setKind] = useState<ChatFileKind>("all");
  const [sort, setSort] = useState<ChatFileSort>("document-first");
  const groups = result?.groups ?? [];
  const totalCount = groups.reduce((sum, group) => sum + group.items.length, 0);
  const kindCounts = useMemo(() => {
    const counts: Record<ChatFileKind, number> = {
      all: 0,
      document: 0,
      data: 0,
      image: 0,
      code: 0,
      other: 0,
    };
    for (const group of groups) {
      for (const item of group.items) {
        counts.all += 1;
        counts[classifyChatFileKind(item)] += 1;
      }
    }
    return counts;
  }, [groups]);
  const filteredGroups = useMemo(() => {
    const normalized = query.trim();
    return groups
      .map((group) => ({
        ...group,
        items: sortChatFiles(
          group.items.filter(
            (item) =>
              (kind === "all" || classifyChatFileKind(item) === kind) &&
              (!normalized || pcFileMatchesQuery(item, normalized)),
          ),
          sort,
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, kind, query, sort]);
  const filteredCount = filteredGroups.reduce(
    (sum, group) => sum + group.items.length,
    0,
  );
  const visibleGroups = useMemo(() => {
    let remaining = visibleLimit;
    const output: typeof filteredGroups = [];
    for (const group of filteredGroups) {
      if (remaining <= 0) break;
      const items = group.items.slice(0, remaining);
      output.push({ ...group, items });
      remaining -= items.length;
    }
    return output;
  }, [filteredGroups, visibleLimit]);
  const shownCount = visibleGroups.reduce(
    (sum, group) => sum + group.items.length,
    0,
  );
  useEffect(() => {
    if (!open) {
      setQuery("");
      setVisibleLimit(CHAT_FILE_PAGE_SIZE);
      setKind("all");
      setSort("document-first");
    }
  }, [open, result?.generatedAt]);
  const handleOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const height = Math.round(event.nativeEvent.layout.height);
    if (height > 0) {
      setOverlayHeight((previous) =>
        previous === height ? previous : height,
      );
    }
  }, []);
  const handleBackdropPress = useCallback(() => {
    if (keyboardVisible || query.trim()) {
      searchInputRef.current?.blur();
      return;
    }
    onClose();
  }, [keyboardVisible, onClose, query]);
  useEffect(() => {
    setVisibleLimit(CHAT_FILE_PAGE_SIZE);
  }, [kind, query, result?.generatedAt, sort]);
  if (!open) return null;
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 1200,
        backgroundColor: "rgba(0,0,0,0.45)",
        justifyContent: "flex-end",
      }}
      testID="vsc-chat-files-sheet"
      onLayout={handleOverlayLayout}
    >
      <Pressable
        accessibilityLabel="关闭文件抽屉"
        testID="vsc-chat-files-sheet-backdrop"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        onPress={handleBackdropPress}
      />
      <View
        testID="vsc-chat-files-sheet-panel"
        style={{
          maxHeight: sheetMaxHeight,
          minHeight: compactKeyboardChrome ? Math.min(sheetMaxHeight, 64) : undefined,
          marginBottom: keyboardInset,
          borderTopLeftRadius: 18,
          borderTopRightRadius: 18,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          paddingBottom: compact ? 10 : 18,
        }}
      >
        {!compactKeyboardChrome ? (
          <>
            <View
              style={{
                width: 38,
                height: 5,
                borderRadius: 999,
                backgroundColor: theme.colors.border,
                alignSelf: "center",
                marginVertical: 8,
              }}
            />
            <View
              style={{
                minHeight: MIN_TOUCH_TARGET,
                paddingHorizontal: 14,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Icon name="Paperclip" size={17} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", flex: 1 }}>
                {t("detail.filesSheetTitle")} · {
                  query.trim()
                    ? serverSearch
                      ? `${t("files.matches")} ${filteredCount}`
                      : `${filteredCount}/${totalCount}`
                    : totalCount
                }
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭"
                testID="vsc-chat-files-sheet-close"
                style={{ minWidth: MIN_TOUCH_TARGET, minHeight: MIN_TOUCH_TARGET, alignItems: "center", justifyContent: "center" }}
                onPress={onClose}
              >
                <Icon name="X" size={19} color={theme.colors.foreground} />
              </Pressable>
            </View>
          </>
        ) : null}
        <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>
            <View
              style={{
                minHeight: MIN_TOUCH_TARGET,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 10,
                backgroundColor: theme.colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 11,
                gap: 8,
              }}
            >
              <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
              <ImeSafeTextInput
                ref={searchInputRef}
                accessibilityLabel={t("files.searchInChat")}
                testID="vsc-chat-files-search"
                initialValue={query}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                placeholder={t("files.searchInChat")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  flex: 1,
                  minHeight: MIN_TOUCH_TARGET - 2,
                  color: theme.colors.foreground,
                  fontSize: 13.5,
                }}
                onChangeText={setQuery}
              />
              {query ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清除文件搜索"
                  testID="vsc-chat-files-search-clear"
                  style={{
                    minWidth: MIN_TOUCH_TARGET,
                    minHeight: MIN_TOUCH_TARGET,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  onPress={() => {
                    setQuery("");
                    searchInputRef.current?.clear();
                    searchInputRef.current?.focus();
                  }}
                >
                  <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
            {searching ? (
              <View
                style={{
                  paddingHorizontal: 4,
                  paddingTop: 6,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
                testID="vsc-chat-files-searching"
              >
                <Loading />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  正在搜索当前对话的完整文件索引…
                </Text>
              </View>
            ) : null}
            {!compactKeyboardChrome ? (
            <>
            <View
              accessibilityRole="toolbar"
              testID="vsc-chat-files-kind-filter"
              style={{
                flexDirection: "row",
                gap: 6,
                paddingTop: 7,
                flexWrap: "nowrap",
              }}
            >
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ gap: 6 }}
              >
                {CHAT_FILE_KIND_ORDER.filter(
                  (itemKind) =>
                    itemKind === "all" ||
                    itemKind === kind ||
                    kindCounts[itemKind] > 0,
                ).map((itemKind) => {
                  const selected = itemKind === kind;
                  return (
                    <Pressable
                      key={itemKind}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      testID={`vsc-chat-files-kind-${itemKind}`}
                      style={{
                        minHeight: MIN_TOUCH_TARGET,
                        paddingHorizontal: 11,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        backgroundColor: selected
                          ? theme.colors.surface2
                          : theme.colors.surface1,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                      }}
                      onPress={() => setKind(itemKind)}
                    >
                      <Text
                        style={{
                          color: selected
                            ? theme.colors.accent
                            : theme.colors.foreground,
                          fontSize: 12.5,
                          fontWeight: selected ? "700" : "600",
                        }}
                      >
                        {chatFileKindLabel(itemKind, chatFileKindLabels)}
                      </Text>
                      <Text
                        style={{
                          color: selected
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                          fontSize: 11.5,
                        }}
                      >
                        {kindCounts[itemKind]}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingTop: 6,
                gap: 8,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                }}
                numberOfLines={1}
              >
                {kind === "all"
                  ? t("files.kindAll")
                  : `${chatFileKindLabel(kind, chatFileKindLabels)} · ${filteredCount}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("files.sortToggle")}
                testID="vsc-chat-files-sort"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  paddingHorizontal: 9,
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                }}
                onPress={() =>
                  setSort((current) =>
                    current === "document-first" ? "recent" : "document-first",
                  )
                }
              >
                <Icon
                  name={sort === "document-first" ? "ArrowDownAZ" : "Clock"}
                  size={14}
                  color={theme.colors.foreground}
                />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {sort === "document-first"
                    ? t("files.sortDocumentFirst")
                    : t("files.sortRecent")}
                </Text>
              </Pressable>
            </View>
            </>
            ) : null}
            </View>
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="none"
          style={{ flexGrow: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}
        >
          {!result ? (
            <View style={{ paddingVertical: 28, alignItems: "center" }}><Loading /></View>
          ) : filteredGroups.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, padding: 14 }}>
              {query.trim() ? t("files.searchEmpty") : t("files.empty")}
            </Text>
          ) : (
            <>
            {visibleGroups.map((group, index) => (
              <View key={group.sessionUri ?? `group-${index}`} style={{ gap: 6, marginTop: 8 }}>
                <View style={cardStyle(theme)}>
                  {group.items.map((item, itemIndex) => (
                    <PcFileRow
                      key={`${item.path}-${itemIndex}`}
                      item={item}
                      theme={theme}
                      compact={compact}
                      onPress={onOpen}
                      disabled={searching}
                    />
                  ))}
                </View>
              </View>
            ))}
            {shownCount < filteredCount ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-chat-files-show-more"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  marginTop: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                onPress={() =>
                  setVisibleLimit((value) =>
                    Math.min(filteredCount, value + CHAT_FILE_PAGE_SIZE),
                  )
                }
              >
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                  {t("files.showMore")} {Math.min(CHAT_FILE_PAGE_SIZE, filteredCount - shownCount)}
                </Text>
              </Pressable>
            ) : null}
            </>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

export function PcFilesScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const { t } = useBridgeTranslation();
  const toast = useToast();
  const compact = layout.compact;
  const fetchFiles = useRpc(listPcFilesRpc);
  const resolvePath = useRpc(resolvePcPathRpc);
  const listDirectory = useRpc(listPcDirectoryRpc);
  const saveUiState = useRpc(saveUiStateRpc);
  const [query, setQuery] = useState("");
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [visibleFileLimit, setVisibleFileLimit] = useState(GLOBAL_FILE_PAGE_SIZE);
  const isPathMode = looksLikePcPathInput(query);
  useEffect(() => {
    setVisibleFileLimit(GLOBAL_FILE_PAGE_SIZE);
  }, [fileSearchQuery]);
  useEffect(() => {
    if (isPathMode) {
      setFileSearchQuery("");
      return;
    }
    const timer = setTimeout(() => setFileSearchQuery(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query, isPathMode]);
  const listQuery = useQuery({
    queryKey: ["vsc-pc-files", "home", fileSearchQuery],
    queryFn: () => fetchFiles({
      limit: 500,
      ...(fileSearchQuery ? { query: fileSearchQuery } : {}),
    }),
    staleTime: 30_000,
  });
  const [resolvedPath, setResolvedPath] = useState<Awaited<ReturnType<typeof resolvePath>> | null>(null);
  const [resolvingPath, setResolvingPath] = useState(false);
  const resolveSeqRef = useRef(0);
  const [browsePath, setBrowsePath] = useState<string | null>(null);
  const [directoryEntries, setDirectoryEntries] = useState<PcDirectoryEntry[]>([]);
  const [directoryCursor, setDirectoryCursor] = useState<string | null>(null);
  const [directoryMeta, setDirectoryMeta] = useState<Awaited<ReturnType<typeof listDirectory>> | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directorySort, setDirectorySort] = useState<"name" | "modified">("name");
  const [readerFile, setReaderFile] = useState<PcFileItem | null>(null);
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !looksLikePcPathInput(trimmed)) {
      resolveSeqRef.current += 1;
      setResolvedPath(null);
      setResolvingPath(false);
      return;
    }
    const seq = resolveSeqRef.current + 1;
    resolveSeqRef.current = seq;
    setResolvingPath(true);
    const timer = setTimeout(() => {
      void resolvePath({ path: trimmed })
        .then((result) => {
          if (resolveSeqRef.current !== seq) return;
          setResolvedPath(result);
          setResolvingPath(false);
        })
        .catch((err: unknown) => {
          if (resolveSeqRef.current !== seq) return;
          setResolvedPath(null);
          setResolvingPath(false);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [query, resolvePath, toast]);

  const allItems = useMemo(() => {
    const data = listQuery.data;
    if (!data) return [];
    return dedupePcItems([
      ...data.pinned,
      ...data.recentlyOpened,
      ...data.groups.flatMap((group) => group.items),
    ]);
  }, [listQuery.data]);
  const matches = useMemo(
    () =>
      query.trim() && !isPathMode
        ? allItems
            .filter((item) =>
              pcFileMatchesQuery(item, query),
            )
            .sort(
              (left, right) =>
                (Date.parse(right.modifiedAt) || 0) -
                (Date.parse(left.modifiedAt) || 0),
            )
        : [],
    [allItems, query, isPathMode],
  );

  const openItem = useCallback(
    (item: PcFileItem) => {
      setReaderFile(item);
      void saveUiState({ pcRecentlyOpenedFile: { path: item.path } })
        .then(() => listQuery.refetch())
        .catch(() => {});
    },
    [saveUiState, listQuery],
  );

  const handleTogglePin = useCallback(
    (targetPath: string, pinned: boolean) => {
      void saveUiState({ pcPinnedFile: { path: targetPath, pinned } })
        .then(() => listQuery.refetch())
        .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
    },
    [saveUiState, listQuery, toast],
  );

  const loadDirectory = useCallback(
    (
      targetPath: string,
      cursor: string | null = null,
      append = false,
      sortOverride?: "name" | "modified",
    ) => {
      setBrowsePath(targetPath);
      setDirectoryLoading(true);
      void listDirectory({
        path: targetPath,
        cursor,
        limit: 80,
        sort: sortOverride ?? directorySort,
      })
        .then((result) => {
          setDirectoryMeta(result);
          setDirectoryEntries((prev) => append ? [...prev, ...result.entries] : result.entries);
          setDirectoryCursor(result.nextCursor);
          setDirectoryLoading(false);
        })
        .catch((err: unknown) => {
          setDirectoryMeta(null);
          setDirectoryEntries([]);
          setDirectoryCursor(null);
          setDirectoryLoading(false);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    },
    [listDirectory, toast, directorySort],
  );

  const openResolved = useCallback(() => {
    if (!resolvedPath?.normalizedPath) return;
    if (resolvedPath.kind === "directory" || resolvedPath.kind === "drive_root") {
      setQuery("");
      loadDirectory(resolvedPath.normalizedPath);
      return;
    }
    if (resolvedPath.kind === "file") {
      openItem({
        path: resolvedPath.normalizedPath,
        name: resolvedPath.name,
        foldedName: resolvedPath.name,
        extension: resolvedPath.name.includes(".") ? resolvedPath.name.split(".").pop()!.toLowerCase() : "",
        sizeBytes: resolvedPath.sizeBytes ?? 0,
        modifiedAt: resolvedPath.modifiedAt ?? new Date(0).toISOString(),
        sensitive: resolvedPath.sensitive,
        source: "recent_open",
        sessionUri: null,
        sessionTitle: null,
      });
    }
  }, [resolvedPath, loadDirectory, openItem]);

  const pinnedPaths = listQuery.data?.pinned.map((item) => item.path) ?? [];
  const data = listQuery.data;
  const visibleGroups = useMemo(() => {
    let remaining = visibleFileLimit;
    const output: NonNullable<typeof data>["groups"] = [];
    for (const group of data?.groups ?? []) {
      if (remaining <= 0) break;
      const items = group.items
        .slice()
        .sort(
          (left, right) =>
            (Date.parse(right.modifiedAt) || 0) -
            (Date.parse(left.modifiedAt) || 0),
        )
        .slice(0, remaining);
      output.push({ ...group, items });
      remaining -= items.length;
    }
    return output;
  }, [data?.groups, visibleFileLimit]);
  const visibleGroupItemCount = visibleGroups.reduce(
    (sum, group) => sum + group.items.length,
    0,
  );
  const totalGroupItemCount = (data?.groups ?? []).reduce(
    (sum, group) => sum + group.items.length,
    0,
  );
  const breadcrumb = useMemo(
    () => (browsePath && browsePath !== "pc://drives" ? breadcrumbParts(browsePath) : []),
    [browsePath],
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }} testID="vsc-pc-files-screen">
      <View
        style={{
          minHeight: MIN_TOUCH_TARGET + 10,
          paddingHorizontal: compact ? 12 : 18,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Icon name="Files" size={20} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700", flex: 1 }}>
          {t("files.title")}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("files.refresh")}
          testID="vsc-pc-files-refresh"
          style={{ minWidth: MIN_TOUCH_TARGET, minHeight: MIN_TOUCH_TARGET, alignItems: "center", justifyContent: "center" }}
          onPress={() => {
            void listQuery.refetch();
            if (browsePath) loadDirectory(browsePath);
          }}
        >
          <Icon name="RefreshCw" size={18} color={theme.colors.foreground} />
        </Pressable>
      </View>

      <View style={{ paddingHorizontal: 12, paddingTop: 10 }}>
        <View
          style={{
            minHeight: MIN_TOUCH_TARGET,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 11,
            backgroundColor: theme.colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 11,
            gap: 8,
          }}
        >
          <Icon name="Search" size={17} color={theme.colors.foregroundMuted} />
          <TextInput
            accessibilityLabel={t("files.searchPlaceholder")}
            testID="vsc-pc-files-search"
            value={query}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            placeholder={t("files.searchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{ flex: 1, minHeight: MIN_TOUCH_TARGET - 2, color: theme.colors.foreground, fontSize: 14 }}
            onChangeText={setQuery}
            onSubmitEditing={openResolved}
          />
          {query ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清除搜索"
              style={{ minWidth: 32, minHeight: MIN_TOUCH_TARGET, alignItems: "center", justifyContent: "center" }}
              onPress={() => {
                setQuery("");
                setBrowsePath(null);
              }}
            >
              <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView
        contentContainerStyle={{ padding: compact ? 12 : 18, paddingBottom: 36 }}
        keyboardShouldPersistTaps="handled"
        testID="vsc-pc-files-scroll"
      >
        {data?.warning ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12, lineHeight: 18, marginBottom: 6 }}>
            {data.warning}
          </Text>
        ) : null}

        {isPathMode ? (
          <>
            {resolvingPath ? (
              <View style={{ paddingVertical: 20, alignItems: "center" }}><Loading /></View>
            ) : resolvedPath ? (
              <View style={cardStyle(theme)}>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-pc-files-resolved-path"
                  style={{ minHeight: 58, padding: 12, flexDirection: "row", alignItems: "center", gap: 9 }}
                  onPress={openResolved}
                >
                  <Icon
                    name={resolvedPath.kind === "directory" || resolvedPath.kind === "drive_root" ? "Folder" : "FileText"}
                    size={18}
                    color={resolvedPath.ok ? theme.colors.accent : theme.colors.statusDanger}
                  />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
                      {resolvedPath.ok
                        ? resolvedPath.kind === "file"
                          ? t("files.openPath", { path: resolvedPath.name })
                          : t("files.enterPath", { path: resolvedPath.name })
                        : resolvedPath.errorCode === "ENOENT" || resolvedPath.errorCode === "ENOTDIR"
                          ? t("files.pathNotFound")
                          : t("files.accessDenied")}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11 }} numberOfLines={2}>
                      {resolvedPath.normalizedPath ?? query}
                    </Text>
                  </View>
                  {resolvedPath.ok ? <Icon name="ChevronRight" size={17} color={theme.colors.foregroundMuted} /> : null}
                </Pressable>
              </View>
            ) : null}
            {resolvedPath?.completions?.length ? (
              <>
                {sectionHeader(t("files.matches"), theme)}
                <View style={cardStyle(theme)}>
                  {resolvedPath.completions.map((entry) => (
                    <Pressable
                      key={entry.path}
                      accessibilityRole="button"
                      style={{
                        minHeight: MIN_TOUCH_TARGET,
                        paddingHorizontal: 12,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 9,
                        borderBottomWidth: 1,
                        borderBottomColor: theme.colors.border,
                      }}
                      onPress={() =>
                        entry.isDirectory
                          ? loadDirectory(entry.path)
                          : openItem(itemFromDirectoryEntry(entry))
                      }
                    >
                      <Icon name={entry.isDirectory ? "Folder" : "FileText"} size={16} color={theme.colors.accent} />
                      <Text style={{ color: theme.colors.foreground, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                        {entry.name}{entry.isDirectory ? "/" : ""}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </>
            ) : null}
          </>
        ) : browsePath ? (
          <>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, marginBottom: 8 }}>
              {browsePath === "pc://drives" ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>此电脑</Text>
              ) : breadcrumb.map((crumb, index) => (
                <Pressable
                  key={`${crumb.path}-${index}`}
                  accessibilityRole="button"
                  style={{ minHeight: 30, justifyContent: "center" }}
                  onPress={() => loadDirectory(crumb.path)}
                >
                  <Text style={{ color: index === breadcrumb.length - 1 ? theme.colors.foreground : theme.colors.accent, fontSize: 12 }}>
                    {crumb.label} /
                  </Text>
                </Pressable>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="切换目录排序"
                testID="vsc-pc-files-sort"
                style={{
                  minHeight: 32,
                  paddingHorizontal: 9,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                  marginLeft: "auto",
                }}
                onPress={() => {
                  const next = directorySort === "name" ? "modified" : "name";
                  setDirectorySort(next);
                  loadDirectory(browsePath, null, false, next);
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: "600" }}>
                  {directorySort === "name" ? "名称" : "修改时间"}
                </Text>
              </Pressable>
            </View>
            {directoryMeta?.error ? (
              <View style={[cardStyle(theme), { padding: 14, gap: 6 }]}>
                <Text style={{ color: theme.colors.statusDanger, fontSize: 14, fontWeight: "700" }}>
                  {t("files.accessDenied")}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{directoryMeta.error}</Text>
              </View>
            ) : (
              <View style={cardStyle(theme)}>
                {directoryLoading && directoryEntries.length === 0 ? (
                  <View style={{ paddingVertical: 22, alignItems: "center" }}><Loading /></View>
                ) : directoryEntries.length === 0 ? (
                  <Text style={{ color: theme.colors.foregroundMuted, padding: 14, fontSize: 13 }}>
                    {t("files.folderEmpty")}
                  </Text>
                ) : directoryEntries.map((entry) => (
                  <Pressable
                    key={entry.path}
                    accessibilityRole="button"
                    style={{
                      minHeight: MIN_TOUCH_TARGET + 6,
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      borderBottomWidth: 1,
                      borderBottomColor: theme.colors.border,
                    }}
                    onPress={() =>
                      entry.isDirectory
                        ? loadDirectory(entry.path)
                        : openItem(itemFromDirectoryEntry(entry))
                    }
                  >
                    <Icon name={entry.isDirectory ? "Folder" : "FileText"} size={17} color={entry.isDirectory ? theme.colors.accent : theme.colors.foregroundMuted} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 13.5 }} numberOfLines={1}>
                        {entry.name}{entry.isDirectory ? "/" : ""}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                        {entry.isDirectory ? "目录" : formatFileSizeShort(entry.sizeBytes ?? 0)}
                        {entry.sensitive ? ` · ${t("files.sensitiveBadge")}` : ""}
                        {entry.modifiedAt ? ` · ${entry.modifiedAt.replace("T", " ").slice(0, 16)}` : ""}
                      </Text>
                    </View>
                    {entry.isSymlink ? <Icon name="Link" size={14} color={theme.colors.foregroundMuted} /> : null}
                    {entry.isDirectory ? <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} /> : null}
                  </Pressable>
                ))}
              </View>
            )}
            {directoryMeta?.capped ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 11.5, paddingTop: 8 }}>
                {t("files.directoryCap")}
              </Text>
            ) : null}
            {directoryCursor ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-pc-files-more"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  marginTop: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                onPress={() => loadDirectory(browsePath, directoryCursor, true)}
              >
                {directoryLoading ? <Loading /> : <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>{t("files.showMore")}</Text>}
              </Pressable>
            ) : null}
          </>
        ) : query.trim() ? (
          <>
            {sectionHeader(t("files.matches"), theme)}
            <View style={cardStyle(theme)}>
              {matches.length ? matches.slice(0, visibleFileLimit).map((item) => (
                <PcFileRow key={item.path} item={item} theme={theme} compact={compact} onPress={openItem} />
              )) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, padding: 14 }}>
                  {t("files.empty")}
                </Text>
              )}
            </View>
            {matches.length > visibleFileLimit ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-pc-files-search-show-more"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  marginTop: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                onPress={() =>
                  setVisibleFileLimit((value) =>
                    Math.min(matches.length, value + GLOBAL_FILE_PAGE_SIZE),
                  )
                }
              >
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                  {t("files.showMore")} {Math.min(GLOBAL_FILE_PAGE_SIZE, matches.length - visibleFileLimit)}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            {data?.pinned.length ? (
              <>
                {sectionHeader(t("files.pinned"), theme)}
                <View style={cardStyle(theme)}>
                  {data.pinned.map((item) => (
                    <PcFileRow key={item.path} item={item} theme={theme} compact={compact} onPress={openItem} />
                  ))}
                </View>
              </>
            ) : null}

            {data?.recentlyOpened.length ? (
              <>
                {sectionHeader(t("files.recentOpened"), theme)}
                <View style={cardStyle(theme)}>
                  {data.recentlyOpened.slice(0, 12).map((item) => (
                    <PcFileRow key={item.path} item={item} theme={theme} compact={compact} onPress={openItem} />
                  ))}
                </View>
              </>
            ) : null}

            {data?.groups.length ? sectionHeader(t("files.recentOutput"), theme) : null}
            {visibleGroups.map((group, index) => (
              <View key={`${group.sessionUri ?? "unknown"}-${index}`} style={{ marginBottom: 10 }}>
                <View style={cardStyle(theme)}>
                  <View
                    style={{
                      minHeight: 36,
                      paddingHorizontal: 12,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 7,
                      borderBottomWidth: 1,
                      borderBottomColor: theme.colors.border,
                    }}
                  >
                    <Icon name="MessageSquareCode" size={14} color={theme.colors.accent} />
                    <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                      {group.title}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>
                      {group.modifiedAt?.replace("T", " ").slice(5, 16) ?? ""}
                    </Text>
                  </View>
                  {group.items.map((item) => (
                    <PcFileRow key={`${item.path}-${item.source}`} item={item} theme={theme} compact={compact} onPress={openItem} />
                  ))}
                </View>
              </View>
            ))}
            {visibleGroupItemCount < totalGroupItemCount ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-pc-files-show-more"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  marginBottom: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                onPress={() =>
                  setVisibleFileLimit((value) =>
                    Math.min(totalGroupItemCount, value + GLOBAL_FILE_PAGE_SIZE),
                  )
                }
              >
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                  {t("files.showMore")} {Math.min(GLOBAL_FILE_PAGE_SIZE, totalGroupItemCount - visibleGroupItemCount)}
                </Text>
              </Pressable>
            ) : null}

            {sectionHeader(t("files.browse"), theme)}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(data?.quickRoots ?? []).map((root) => (
                <Pressable
                  key={`${root.key}-${root.path}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !root.available }}
                  disabled={!root.available}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    paddingHorizontal: 12,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    opacity: root.available ? 1 : 0.45,
                  }}
                  onPress={() => loadDirectory(root.path)}
                >
                  <Icon name={root.key === "computer" ? "Monitor" : "Folder"} size={15} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>{root.label}</Text>
                </Pressable>
              ))}
            </View>
            {listQuery.isLoading ? (
              <View style={{ paddingVertical: 20, alignItems: "center", gap: 8 }}>
                <Loading />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("files.loading")}</Text>
              </View>
            ) : !data?.groups.length && !data?.pinned.length && !data?.recentlyOpened.length ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, padding: 14, textAlign: "center" }}>
                {t("files.empty")}
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>

      <FilePreviewModal
        open={readerFile !== null}
        onClose={() => setReaderFile(null)}
        target={readerFile ? pcItemToPreviewTarget(readerFile) : null}
        sessionUri="pc-files:global"
        host={host ?? null}
        navigation={navigation}
        theme={theme}
        compact={compact}
        pcFile={readerFile}
        pinnedPcPaths={pinnedPaths}
        onTogglePcPin={handleTogglePin}
        onOpenSourceChat={(sessionUri) => {
          setReaderFile(null);
          pcFilesChatOpener?.(sessionUri);
        }}
      />
    </View>
  );
}
