import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import {
  listWorkspaceImagesRpc,
  readWorkspaceImageRpc,
  type ImageAttachment,
  type WorkspaceImageEntry,
} from "../shared/contracts";
import { formatFileSizeShort } from "../shared/formatters";
import { ImeSafeTextInput } from "./ime-text-input";
import { MIN_TOUCH_TARGET } from "./styles";

export interface ImageAttachmentPickerProps {
  workspaceFolder: string | null;
  attachments: readonly ImageAttachment[];
  onChange: (attachments: ImageAttachment[]) => void;
  theme: PluginTheme;
  compact: boolean;
}

export function ImageAttachmentPicker({
  workspaceFolder,
  attachments,
  onChange,
  theme,
  compact,
}: ImageAttachmentPickerProps) {
  const toast = useToast();
  const listImages = useRpc(listWorkspaceImagesRpc);
  const readImage = useRpc(readWorkspaceImageRpc);
  const listImagesRef = useRef(listImages);
  const readImageRef = useRef(readImage);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [queryRevision, setQueryRevision] = useState(0);
  const [entries, setEntries] = useState<WorkspaceImageEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [readingPath, setReadingPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const effectiveFolder = workspaceFolder?.trim() || "";
  const attachmentsRef = useRef<readonly ImageAttachment[]>(attachments);
  const previousFolderRef = useRef(effectiveFolder);

  useEffect(() => {
    listImagesRef.current = listImages;
    readImageRef.current = readImage;
  }, [listImages, readImage]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(() => {
    if (previousFolderRef.current === effectiveFolder) return;
    previousFolderRef.current = effectiveFolder;
    if (attachmentsRef.current.length > 0) onChange([]);
  }, [effectiveFolder, onChange]);

  const loadEntries = useCallback(
    (search: string) => {
      if (!effectiveFolder) {
        setEntries([]);
        setError("请先选择电脑端主工作区目录。");
        return;
      }
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      setError(null);
      void Promise.resolve(
        listImagesRef.current({
          workspaceFolder: effectiveFolder,
          query: search.trim() || undefined,
          limit: 24,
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
    const timer = setTimeout(() => loadEntries(query), 180);
    return () => clearTimeout(timer);
  }, [open, query, loadEntries]);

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
        width: compact ? 54 : 64,
        height: compact ? 54 : 64,
        borderRadius: 9,
        backgroundColor: theme.colors.surface2,
      },
      selectedRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        padding: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      entry: {
        minHeight: MIN_TOUCH_TARGET,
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
    }),
    [theme, compact],
  );

  const addEntry = useCallback(
    (entry: WorkspaceImageEntry) => {
      const current = attachmentsRef.current;
      if (readingPath !== null) return;
      if (current.length >= 4) {
        toast.error("一次最多添加 4 张图片");
        return;
      }
      if (current.some((item) => item.path === entry.path)) return;
      setReadingPath(entry.path);
      void Promise.resolve(
        readImageRef.current({ workspaceFolder: effectiveFolder, path: entry.path }),
      )
        .then(({ attachment }) => {
          const latest = attachmentsRef.current;
          if (latest.length < 4 && !latest.some((item) => item.path === attachment.path)) {
            onChange([...latest, attachment]);
          }
          setReadingPath(null);
          toast.show(`已添加图片：${attachment.displayName}`, { variant: "success" });
        })
        .catch((err: unknown) => {
          setReadingPath(null);
          toast.error(err instanceof Error ? err.message : "读取图片失败");
        });
    },
    [effectiveFolder, onChange, readingPath, toast],
  );

  return (
    <>
      <View style={{ gap: 8 }} testID="vsc-image-attachment-picker">
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              effectiveFolder
                ? "从当前工作区添加图片，支持 PNG、JPG、WebP、GIF、BMP，单张不超过 2 MB，最多 4 张"
                : "先选择工作区后才能添加图片"
            }
            testID="vsc-image-attachment-open"
            style={[styles.addButton, !effectiveFolder ? { opacity: 0.5 } : null]}
            disabled={!effectiveFolder}
            onPress={() => {
              setQuery("");
              setQueryRevision((value) => value + 1);
              setOpen(true);
            }}
          >
            <Icon name="ImagePlus" size={16} color={theme.colors.accent} />
            <Text style={[styles.actionText, { color: theme.colors.accent }]}>
              {effectiveFolder ? "添加图片" : "先选工作区"}
            </Text>
          </Pressable>
        </View>

        {attachments.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
          >
            {attachments.map((attachment) => (
              <View key={attachment.id} style={styles.selectedRow}>
                <Image
                  source={{ uri: `data:${attachment.mimeType};base64,${attachment.dataBase64}` }}
                  style={styles.thumb}
                  resizeMode="cover"
                  accessibilityLabel={attachment.displayName}
                />
                <View style={{ flex: 1, maxWidth: compact ? 150 : 190, gap: 2 }}>
                  <Text style={styles.entryName} numberOfLines={1}>{attachment.displayName}</Text>
                  <Text style={styles.hint}>{formatFileSizeShort(attachment.sizeBytes)}</Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除图片 ${attachment.displayName}`}
                  testID={`vsc-image-remove-${attachment.id}`}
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
        title="从工作区添加图片"
        icon={<Icon name="ImagePlus" size={18} color={theme.colors.accent} />}
        onOpenChange={setOpen}
      >
        <Modal.Content scrollable={false}>
          <View style={{ flex: 1, padding: compact ? 12 : 16, gap: 10 }} testID="vsc-image-picker-modal">
            <ImeSafeTextInput
              accessibilityLabel="搜索工作区图片"
              testID="vsc-image-picker-search"
              style={styles.search}
              initialValue={query}
              resetRevision={queryRevision}
              placeholder="按文件名或相对路径筛选图片…"
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={setQuery}
            />
            <Text style={styles.hint}>
              当前工作区内 PNG / JPG / WebP / GIF / BMP，单张 ≤ 2 MB，最多 4 张。手机相册/相机选择器由 Paseo SDK 限制，需先把照片同步到此工作区。
            </Text>
            {loading ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
                <Loading />
                <Text style={styles.hint}>正在扫描图片…</Text>
              </View>
            ) : error ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.entryName, { color: theme.colors.statusDanger }]}>{error}</Text>
                <Pressable
                  accessibilityRole="button"
                  style={styles.addButton}
                  testID="vsc-image-picker-retry"
                  onPress={() => loadEntries(query)}
                >
                  <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
                  <Text style={styles.actionText}>重试</Text>
                </Pressable>
              </View>
            ) : (
              <ScrollView contentContainerStyle={{ gap: 8, paddingBottom: 20 }}>
                {entries.length === 0 ? (
                  <Text style={styles.hint}>当前工作区没有找到 2 MB 以内的图片。</Text>
                ) : (
                  entries.map((entry) => {
                    const selected = attachments.some((item) => item.path === entry.path);
                    const busy = readingPath === entry.path;
                    return (
                      <Pressable
                        key={entry.path}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: busy || attachments.length >= 4 }}
                        testID={`vsc-image-entry-${entry.relativePath}`}
                        style={[
                          styles.entry,
                          selected ? { borderColor: theme.colors.accent } : null,
                          busy ? { opacity: 0.6 } : null,
                        ]}
                        disabled={readingPath !== null || selected || attachments.length >= 4}
                        onPress={() => addEntry(entry)}
                      >
                        <Icon
                          name={selected ? "CircleCheck" : "Image"}
                          size={18}
                          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text style={styles.entryName} numberOfLines={1}>
                            {entry.relativePath}
                          </Text>
                          <Text style={styles.hint}>{formatFileSizeShort(entry.sizeBytes)}</Text>
                        </View>
                        {busy ? <Loading /> : <Icon name="Plus" size={16} color={theme.colors.accent} />}
                      </Pressable>
                    );
                  })
                )}
                {truncated ? (
                  <Text style={styles.hint}>结果已截断；可缩小搜索范围查看更多。</Text>
                ) : null}
              </ScrollView>
            )}
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
