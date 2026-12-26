import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import {
  listAttachmentsRpc,
  MAX_MESSAGE_ATTACHMENTS,
  selectAttachmentRpc,
  type AttachmentEntry,
  type AttachmentSource,
  type MessageAttachment,
} from "../shared/contracts";
import { formatFileSizeShort, formatRelativeTimeZh } from "../shared/formatters";
import { ImeSafeTextInput } from "./ime-text-input";
import { useOperationToast as useToast } from "./operation-toast";
import { MIN_TOUCH_TARGET } from "./styles";

export interface AttachmentPickerProps {
  workspaceFolder: string | null;
  attachments: readonly MessageAttachment[];
  onChange: (attachments: MessageAttachment[]) => void;
  theme: PluginTheme;
  compact: boolean;
  onInputInteractionActivity?: () => void;
  onInputInteractionEnd?: () => void;
  onInputCompositionActiveChange?: (active: boolean) => void;
  triggerVariant?: "full" | "icon";
  hideSelectedChips?: boolean;
}

/** Default prompt used when the user sends attachments without typing anything. */
export function defaultAttachmentPrompt(attachments: readonly MessageAttachment[]): string {
  if (attachments.length === 0) return "";
  return attachments.every((item) => item.kind === "image")
    ? "请分析我附带的图片。"
    : "请查看并分析我附带的文件。";
}

function fileIconName(entry: { kind: string; mimeType: string }): string {
  if (entry.kind === "image") return "Image";
  if (entry.mimeType.startsWith("image/")) return "Image";
  if (entry.mimeType.startsWith("audio/")) return "FileAudio";
  if (entry.mimeType.startsWith("video/")) return "FileVideo";
  if (entry.mimeType.includes("spreadsheet") || entry.mimeType.includes("excel") || entry.mimeType === "text/csv") {
    return "FileSpreadsheet";
  }
  if (entry.mimeType.includes("zip") || entry.mimeType.includes("compressed")) return "FileArchive";
  return "FileText";
}

function extensionLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1, dot + 5).toUpperCase() : "FILE";
}

const SOURCE_TABS: ReadonlyArray<{ source: AttachmentSource; label: string; icon: string }> = [
  { source: "inbox", label: "手机上传", icon: "Smartphone" },
  { source: "workspace", label: "工作区", icon: "FolderOpen" },
];

export function AttachmentPicker({
  workspaceFolder,
  attachments,
  onChange,
  theme,
  compact,
  onInputInteractionActivity,
  onInputInteractionEnd,
  onInputCompositionActiveChange,
  triggerVariant = "full",
  hideSelectedChips = false,
}: AttachmentPickerProps) {
  const toast = useToast();
  const listEntries = useRpc(listAttachmentsRpc);
  const selectEntry = useRpc(selectAttachmentRpc);
  const listRef = useRef(listEntries);
  const selectRef = useRef(selectEntry);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<AttachmentSource>("inbox");
  const [query, setQuery] = useState("");
  const [queryRevision, setQueryRevision] = useState(0);
  const [entries, setEntries] = useState<AttachmentEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectingPath, setSelectingPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const effectiveFolder = workspaceFolder?.trim() || "";
  const attachmentsRef = useRef<readonly MessageAttachment[]>(attachments);
  const previousFolderRef = useRef(effectiveFolder);
  const full = attachments.length >= MAX_MESSAGE_ATTACHMENTS;

  useEffect(() => {
    listRef.current = listEntries;
    selectRef.current = selectEntry;
  }, [listEntries, selectEntry]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(() => {
    if (previousFolderRef.current === effectiveFolder) return;
    previousFolderRef.current = effectiveFolder;
    // Workspace references are only valid for their folder; phone uploads stay attached.
    const kept = attachmentsRef.current.filter((item) => item.source !== "workspace");
    if (kept.length !== attachmentsRef.current.length) onChange(kept);
  }, [effectiveFolder, onChange]);

  const loadEntries = useCallback(
    (activeSource: AttachmentSource, search: string) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (activeSource === "workspace" && !effectiveFolder) {
        setEntries([]);
        setLoading(false);
        setError("当前对话没有工作区目录；请改用“手机上传”。");
        return;
      }
      setLoading(true);
      setError(null);
      void Promise.resolve(
        listRef.current({
          source: activeSource,
          workspaceFolder: activeSource === "workspace" ? effectiveFolder : null,
          query: search.trim() || undefined,
          limit: 40,
        }),
      )
        .then((result) => {
          if (requestSeqRef.current !== seq) return;
          setEntries(result.entries);
          setTruncated(result.truncated);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq) return;
          setLoading(false);
          setError(err instanceof Error ? err.message : String(err));
        });
    },
    [effectiveFolder],
  );

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => loadEntries(source, query), 180);
    return () => clearTimeout(timer);
  }, [open, source, query, loadEntries]);

  const styles = useMemo(
    () => ({
      addButton: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      actionText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      hint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      thumb: {
        width: compact ? 48 : 56,
        height: compact ? 48 : 56,
        borderRadius: 9,
        backgroundColor: theme.colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      selectedRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingLeft: 6,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      entry: {
        minHeight: MIN_TOUCH_TARGET + 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      entryName: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      search: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        paddingHorizontal: 12,
      },
      tab: {
        flex: 1,
        minHeight: MIN_TOUCH_TARGET - 4,
        borderRadius: 8,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
    }),
    [theme, compact],
  );

  const addEntry = useCallback(
    (entry: AttachmentEntry) => {
      const current = attachmentsRef.current;
      if (selectingPath !== null) return;
      if (current.length >= MAX_MESSAGE_ATTACHMENTS) {
        toast.error(`一条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 个附件`);
        return;
      }
      if (current.some((item) => item.path === entry.path)) return;
      setSelectingPath(entry.path);
      void Promise.resolve(
        selectRef.current({
          source: entry.source,
          workspaceFolder: entry.source === "workspace" ? effectiveFolder : null,
          path: entry.path,
        }),
      )
        .then(({ attachment }) => {
          const latest = attachmentsRef.current;
          if (
            latest.length < MAX_MESSAGE_ATTACHMENTS &&
            !latest.some((item) => item.path === attachment.path)
          ) {
            onChange([...latest, attachment]);
          }
          setSelectingPath(null);
          toast.show(`已添加：${attachment.displayName}`, { variant: "success" });
        })
        .catch((err: unknown) => {
          setSelectingPath(null);
          toast.error(err instanceof Error ? err.message : "添加附件失败");
        });
    },
    [effectiveFolder, onChange, selectingPath, toast],
  );

  const openPicker = useCallback(() => {
    setQuery("");
    setQueryRevision((value) => value + 1);
    setOpen(true);
  }, []);

  const emptyText =
    source === "inbox"
      ? null
      : query.trim()
        ? "没有匹配的文件。"
        : "当前工作区没有找到可附加的图片或文档。";

  return (
    <>
      <View style={{ gap: 8 }} testID="vsc-attachment-picker">
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`添加图片或文件，来自手机上传或电脑工作区，最多 ${MAX_MESSAGE_ATTACHMENTS} 个`}
            testID="vsc-attachment-open"
            style={[
              styles.addButton,
              triggerVariant === "icon"
                ? {
                    minWidth: MIN_TOUCH_TARGET,
                    paddingHorizontal: 0,
                  }
                : null,
              full ? { opacity: 0.5 } : null,
            ]}
            disabled={full}
            onPress={openPicker}
          >
            <Icon name="Paperclip" size={16} color={theme.colors.accent} />
            {triggerVariant === "full" ? (
              <Text style={[styles.actionText, { color: theme.colors.accent }]}>
                {attachments.length > 0
                  ? `附件 ${attachments.length}/${MAX_MESSAGE_ATTACHMENTS}`
                  : "添加附件"}
              </Text>
            ) : attachments.length > 0 ? (
              <Text style={[styles.actionText, { color: theme.colors.accent }]}>
                {attachments.length}
              </Text>
            ) : null}
          </Pressable>
        </View>

        {attachments.length > 0 && !hideSelectedChips ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
          >
            {attachments.map((attachment) => (
              <View key={attachment.id} style={styles.selectedRow} testID={`vsc-attachment-chip-${attachment.id}`}>
                {attachment.thumbnailDataUrl ? (
                  <Image
                    source={{ uri: attachment.thumbnailDataUrl }}
                    style={styles.thumb}
                    resizeMode="cover"
                    accessibilityLabel={attachment.displayName}
                  />
                ) : (
                  <View style={styles.thumb}>
                    <Icon name={fileIconName(attachment)} size={18} color={theme.colors.accent} />
                    <Text style={[styles.hint, { fontSize: 10, lineHeight: 12 }]}>
                      {extensionLabel(attachment.displayName)}
                    </Text>
                  </View>
                )}
                <View style={{ maxWidth: compact ? 130 : 180, gap: 2 }}>
                  <Text style={styles.entryName} numberOfLines={1}>{attachment.displayName}</Text>
                  <Text style={styles.hint} numberOfLines={1}>
                    {formatFileSizeShort(attachment.sizeBytes)}
                    {attachment.kind === "file" ? " · 路径引用" : ""}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除附件 ${attachment.displayName}`}
                  testID={`vsc-attachment-remove-${attachment.id}`}
                  style={{
                    minWidth: MIN_TOUCH_TARGET,
                    minHeight: MIN_TOUCH_TARGET,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  onPress={() => onChange(attachments.filter((item) => item.id !== attachment.id))}
                >
                  <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : null}
      </View>

      <Modal
        open={open}
        title="添加附件"
        icon={<Icon name="Paperclip" size={18} color={theme.colors.accent} />}
        onOpenChange={setOpen}
      >
        <Modal.Content scrollable={false}>
          <View style={{ flex: 1, padding: compact ? 12 : 16, gap: 10 }} testID="vsc-attachment-modal">
            <View
              style={{
                flexDirection: "row",
                gap: 4,
                padding: 3,
                borderRadius: 10,
                backgroundColor: theme.colors.surface2,
              }}
              accessibilityRole="tablist"
            >
              {SOURCE_TABS.map((tab) => {
                const active = tab.source === source;
                return (
                  <Pressable
                    key={tab.source}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    testID={`vsc-attachment-tab-${tab.source}`}
                    style={[styles.tab, active ? { backgroundColor: theme.colors.surface1 } : null]}
                    onPress={() => {
                      if (active) return;
                      setEntries([]);
                      setSource(tab.source);
                    }}
                  >
                    <Icon
                      name={tab.icon}
                      size={15}
                      color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[
                        styles.actionText,
                        { color: active ? theme.colors.foreground : theme.colors.foregroundMuted },
                      ]}
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <View style={{ flex: 1 }}>
                <ImeSafeTextInput
                  onInteractionActivity={onInputInteractionActivity}
                  onInteractionEnd={onInputInteractionEnd}
                  onCompositionActiveChange={onInputCompositionActiveChange}
                  accessibilityLabel="按文件名筛选附件"
                  testID="vsc-attachment-search"
                  style={styles.search}
                  initialValue={query}
                  resetRevision={queryRevision}
                  placeholder={source === "inbox" ? "按文件名筛选手机上传…" : "按文件名或相对路径筛选…"}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={setQuery}
                />
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="刷新列表"
                testID="vsc-attachment-refresh"
                style={[styles.addButton, { minWidth: MIN_TOUCH_TARGET, paddingHorizontal: 0 }]}
                onPress={() => loadEntries(source, query)}
              >
                <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
              </Pressable>
            </View>
            <Text style={styles.hint} testID="vsc-attachment-hint">
              {source === "inbox"
                ? `手机上传：在任意 Paseo 对话里点 📎 选照片/文件并发送一次，文件就会存进电脑的 Paseo 收件箱，回到这里点刷新即可。图片 ≤ 5 MB 直接给模型看（大图在电脑端自动压缩到 2048 px），其他文件以路径交给模型读取；已选 ${attachments.length}/${MAX_MESSAGE_ATTACHMENTS}。`
                : `电脑工作区内的图片与文档（PDF、Office、文本、表格、压缩包等）；已选 ${attachments.length}/${MAX_MESSAGE_ATTACHMENTS}。`}
            </Text>
            {loading ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
                <Loading />
                <Text style={styles.hint}>正在读取列表…</Text>
              </View>
            ) : error ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.entryName, { color: theme.colors.statusDanger }]}>{error}</Text>
                <Pressable
                  accessibilityRole="button"
                  style={styles.addButton}
                  testID="vsc-attachment-retry"
                  onPress={() => loadEntries(source, query)}
                >
                  <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
                  <Text style={styles.actionText}>重试</Text>
                </Pressable>
              </View>
            ) : (
              <ScrollView contentContainerStyle={{ gap: 8, paddingBottom: 20 }}>
                {entries.length === 0 ? (
                  emptyText ? (
                    <Text style={styles.hint}>{emptyText}</Text>
                  ) : (
                    <View style={{ gap: 6, paddingVertical: 8 }} testID="vsc-attachment-inbox-empty">
                      <Text style={styles.entryName}>收件箱还没有文件</Text>
                      <Text style={styles.hint}>1. 打开任意 Paseo 智能体对话（不必是 VS Code 对话）。</Text>
                      <Text style={styles.hint}>2. 点输入框旁的 📎 / 图片按钮，选相册照片、拍照或文件，发送一次。</Text>
                      <Text style={styles.hint}>3. 回到这里点右上角刷新，刚上传的文件会排在最前面。</Text>
                    </View>
                  )
                ) : (
                  entries.map((entry, index) => {
                    const selected = attachments.some((item) => item.path === entry.path);
                    const busy = selectingPath === entry.path;
                    return (
                      <Pressable
                        key={entry.path}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: busy || full }}
                        testID={`vsc-attachment-entry-${entry.relativePath}`}
                        style={[
                          styles.entry,
                          selected ? { borderColor: theme.colors.accent } : null,
                          busy ? { opacity: 0.6 } : null,
                        ]}
                        disabled={selectingPath !== null || selected || full}
                        onPress={() => addEntry(entry)}
                      >
                        <Icon
                          name={selected ? "CircleCheck" : fileIconName(entry)}
                          size={18}
                          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text style={[styles.entryName, { flexShrink: 1 }]} numberOfLines={1}>
                              {source === "inbox" ? entry.displayName : entry.relativePath}
                            </Text>
                            {source === "inbox" && index === 0 && !query.trim() ? (
                              <View style={styles.badge}>
                                <Text style={{ color: theme.colors.accentForeground, fontSize: 10, fontWeight: "700" }}>
                                  最新
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={styles.hint} numberOfLines={1}>
                            {formatFileSizeShort(entry.sizeBytes)}
                            {entry.modifiedAt ? ` · ${formatRelativeTimeZh(entry.modifiedAt)}` : ""}
                            {entry.kind === "file" && entry.mimeType.startsWith("image/") ? " · 超 5 MB，按文件发送" : ""}
                          </Text>
                        </View>
                        {busy ? <Loading /> : <Icon name="Plus" size={16} color={theme.colors.accent} />}
                      </Pressable>
                    );
                  })
                )}
                {truncated ? (
                  <Text style={styles.hint}>只显示最近的部分结果；可输入文件名筛选。</Text>
                ) : null}
              </ScrollView>
            )}
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
