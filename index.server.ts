import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clearServerDedupeState,
  handleAnswerInput,
  handleConfirmTool,
  handleCreateChat,
  handleDeleteSession,
  handleEditPendingMessage,
  handleGetAgyRunProgress,
  handleGetBridgeSettings,
  handleGetChatDraft,
  handleGetChatToolDetails,
  handleGetComposeDraft,
  handleGetComposeOptions,
  handleGetSessionDetail,
  handleGetUiState,
  handleListSessions,
  handleRenameSession,
  handleReleaseActiveClient,
  handleRemovePendingMessage,
  handleSaveBridgeSettings,
  handleSaveChatDraft,
  handleSaveComposeDraft,
  handleSaveUiState,
  handleSearchSessions,
  handleSendFollowUp,
  handleSetSessionArchived,
  handleSetSessionPinned,
  handleSetSessionRead,
  handleStopChat,
} from "./server/bridge-handlers";
import { handleFilePreview } from "./server/file-preview";
import {
  handleListPcDirectory,
  handleListPcFiles,
  handlePreviewPcFile,
  handleResolvePcPath,
} from "./server/pc-files";
import { listAttachments, selectAttachment } from "./server/attachments";
import { handleLaunchVscode } from "./server/vscode-launch";
import {
  handleExecuteAutoTasksAction,
  handleGetAutoTasksSnapshot,
  handlePreviewAutoTasksAction,
} from "./server/auto-tasks";
import { clearLiveChatDetailCache } from "./server/live-detail-cache";
import { stopSessionSearchIndex } from "./server/session-search-index";
import {
  clearHealthMonitorState,
  setPaseoPluginNotificationSender,
  type PaseoPluginNotificationSender,
} from "./server/health-monitor";
import {
  closeAllActiveSubscriptions,
  handleChatWatch,
  handleSessionsWatch,
  startInputAttentionWatch,
} from "./server/subscriptions";
import {
  buildConfiguredBudgetUsageSource,
  clearUsageDashboardCache,
  handleGetUsageDashboard,
} from "./server/usage-dashboard";
import { startUsageBackgroundRefresh } from "./server/usage-background-refresh";
import {
  answerInputRpc,
  chatWatchSub,
  confirmToolRpc,
  createChatRpc,
  deleteSessionRpc,
  editPendingMessageRpc,
  filePreviewRpc,
  listPcDirectoryRpc,
  listPcFilesRpc,
  previewPcFileRpc,
  resolvePcPathRpc,
  getAgyRunProgressRpc,
  getBridgeSettingsRpc,
  getChatDraftRpc,
  getChatToolDetailsRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  getUiStateRpc,
  getUsageDashboardRpc,
  listSessionsRpc,
  listAttachmentsRpc,
  selectAttachmentRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  renameSessionRpc,
  saveBridgeSettingsRpc,
  saveChatDraftRpc,
  saveComposeDraftRpc,
  saveUiStateRpc,
  searchSessionsRpc,
  sendFollowUpRpc,
  sessionsWatchSub,
  setSessionArchivedRpc,
  setSessionPinnedRpc,
  setSessionReadRpc,
  stopChatRpc,
} from "./shared/contracts";
import { launchVscodeRpc } from "./shared/vscode-launch-contract";
import {
  autoTasksActionExecuteRpc,
  autoTasksActionPreviewRpc,
  autoTasksSnapshotRpc,
} from "./shared/auto-tasks";

interface PluginServerContext018 extends PluginServerContext {
  readonly notifications?: {
    readonly send?: PaseoPluginNotificationSender;
  };
}

const RPC_SLOW_WARN_MS = 1_000;
const EVENT_LOOP_LAG_WARN_MS = 500;
const EVENT_LOOP_MONITOR_MS = 5_000;

function errorCodeForLog(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code?: unknown }).code ?? "").replace(/[^A-Za-z0-9_.-]/g, "");
    if (code) return code.slice(0, 80);
  }
  return err instanceof Error ? err.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80) : "unknown";
}

async function instrumentRpc<T>(name: string, operation: () => T | Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await operation();
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= RPC_SLOW_WARN_MS) {
      console.warn(`[vscode-chat-bridge] rpc_slow name=${name} duration_ms=${elapsedMs}`);
    }
    return result;
  } catch (err) {
    console.warn(
      `[vscode-chat-bridge] rpc_error name=${name} code=${errorCodeForLog(err)} duration_ms=${Date.now() - startedAt}`,
    );
    throw err;
  }
}

function startEventLoopLagMonitor(): () => void {
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test") return () => {};
  let expectedAt = Date.now() + EVENT_LOOP_MONITOR_MS;
  const timer = setInterval(() => {
    const now = Date.now();
    const lagMs = Math.max(0, now - expectedAt);
    if (lagMs >= EVENT_LOOP_LAG_WARN_MS) {
      console.warn(
        `[vscode-chat-bridge] event_loop_lag duration_ms=${Math.round(lagMs)} threshold_ms=${EVENT_LOOP_LAG_WARN_MS}`,
      );
    }
    expectedAt = now + EVENT_LOOP_MONITOR_MS;
  }, EVENT_LOOP_MONITOR_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

export default function contribute(server: PluginServerContext) {
  const server018 = server as PluginServerContext018;
  const nativeSend =
    typeof server018.notifications?.send === "function"
      ? server018.notifications.send.bind(server018.notifications)
      : null;
  const restoreNotificationSender = setPaseoPluginNotificationSender(nativeSend);
  const stopEventLoopLagMonitor = startEventLoopLagMonitor();
  const stopInputAttentionWatch = startInputAttentionWatch();
  const stopUsageBackgroundRefresh = startUsageBackgroundRefresh();

  server.handle(listSessionsRpc, (input) =>
    instrumentRpc("sessions.list", () => handleListSessions(input)));
  server.handle(searchSessionsRpc, (input) =>
    instrumentRpc("sessions.search", () => handleSearchSessions(input)));
  server.handle(launchVscodeRpc, () =>
    instrumentRpc("vscode.launch", () => handleLaunchVscode()));
  server.handle(getSessionDetailRpc, (input) =>
    instrumentRpc("session.detail", () => handleGetSessionDetail(input)));
  server.handle(getChatToolDetailsRpc, (input) =>
    instrumentRpc("chat.tool_details", () => handleGetChatToolDetails(input)));
  server.handle(getAgyRunProgressRpc, (input) =>
    instrumentRpc("agy.progress", () => handleGetAgyRunProgress(input)));
  server.handle(getComposeOptionsRpc, (input) =>
    instrumentRpc("compose.options", () => handleGetComposeOptions(input)));
  server.handle(createChatRpc, (input) =>
    instrumentRpc("chat.create", () => handleCreateChat(input)));
  server.handle(sendFollowUpRpc, (input) =>
    instrumentRpc("chat.send", () => handleSendFollowUp(input)));
  server.handle(editPendingMessageRpc, (input) =>
    instrumentRpc("pending.edit", () => handleEditPendingMessage(input)));
  server.handle(removePendingMessageRpc, (input) =>
    instrumentRpc("pending.remove", () => handleRemovePendingMessage(input)));
  server.handle(releaseActiveClientRpc, (input) =>
    instrumentRpc("client.release", () => handleReleaseActiveClient(input)));
  server.handle(stopChatRpc, (input) =>
    instrumentRpc("chat.stop", () => handleStopChat(input)));
  server.handle(answerInputRpc, (input) =>
    instrumentRpc("input.answer", () => handleAnswerInput(input)));
  server.handle(confirmToolRpc, (input) =>
    instrumentRpc("tool.confirm", () => handleConfirmTool(input)));
  server.handle(getComposeDraftRpc, () =>
    instrumentRpc("compose_draft.get", () => handleGetComposeDraft()));
  server.handle(saveComposeDraftRpc, (input) =>
    instrumentRpc("compose_draft.save", () => handleSaveComposeDraft(input)));
  server.handle(getChatDraftRpc, (input) =>
    instrumentRpc("chat_draft.get", () => handleGetChatDraft(input)));
  server.handle(saveChatDraftRpc, (input) =>
    instrumentRpc("chat_draft.save", () => handleSaveChatDraft(input)));
  server.handle(getUiStateRpc, (input) =>
    instrumentRpc("ui_state.get", () => handleGetUiState(input)));
  server.handle(saveUiStateRpc, (input) =>
    instrumentRpc("ui_state.save", () => handleSaveUiState(input)));
  server.handle(setSessionReadRpc, (input) =>
    instrumentRpc("session.set_read", () => handleSetSessionRead(input)));
  server.handle(renameSessionRpc, (input) =>
    instrumentRpc("session.rename", () => handleRenameSession(input)));
  server.handle(setSessionPinnedRpc, (input) =>
    instrumentRpc("session.set_pinned", () => handleSetSessionPinned(input)));
  server.handle(setSessionArchivedRpc, (input) =>
    instrumentRpc("session.set_archived", () => handleSetSessionArchived(input)));
  server.handle(deleteSessionRpc, (input) =>
    instrumentRpc("session.delete", () => handleDeleteSession(input)));
  server.handle(getBridgeSettingsRpc, (input) =>
    instrumentRpc("settings.get", () => handleGetBridgeSettings(input)));
  server.handle(saveBridgeSettingsRpc, (input) =>
    instrumentRpc("settings.save", () => handleSaveBridgeSettings(input)));
  server.handle(filePreviewRpc, (input) =>
    instrumentRpc("file.preview", () => handleFilePreview(input)));
  server.handle(listPcFilesRpc, (input) =>
    instrumentRpc("pc_files.list", () => handleListPcFiles(input)));
  server.handle(resolvePcPathRpc, (input) =>
    instrumentRpc("pc_files.resolve", () => handleResolvePcPath(input)));
  server.handle(listPcDirectoryRpc, (input) =>
    instrumentRpc("pc_files.list_directory", () => handleListPcDirectory(input)));
  server.handle(previewPcFileRpc, (input) =>
    instrumentRpc("pc_files.preview", () => handlePreviewPcFile(input)));
  server.handle(listAttachmentsRpc, (input) =>
    instrumentRpc("attachments.list", () => listAttachments(input)));
  server.handle(selectAttachmentRpc, (input) =>
    instrumentRpc("attachments.select", async () => ({ attachment: await selectAttachment(input) })));
  server.handle(getUsageDashboardRpc, (input, ctx) =>
    instrumentRpc("usage.dashboard", () =>
      handleGetUsageDashboard(input, {
        paseo: ctx?.paseo ?? null,
      }),
    ),
  );
  server.handle(autoTasksSnapshotRpc, (input) =>
    instrumentRpc("auto_tasks.snapshot", () => handleGetAutoTasksSnapshot(input)));
  server.handle(autoTasksActionPreviewRpc, (input) =>
    instrumentRpc("auto_tasks.action_preview", () => handlePreviewAutoTasksAction(input)));
  server.handle(autoTasksActionExecuteRpc, (input) =>
    instrumentRpc("auto_tasks.action_execute", () => handleExecuteAutoTasksAction(input)));

  if (typeof server.registerUsageSource === "function") {
    server.registerUsageSource(buildConfiguredBudgetUsageSource());
  }

  server.handle(sessionsWatchSub, (input, ctx) => handleSessionsWatch(input, ctx));
  server.handle(chatWatchSub, (input, ctx) => handleChatWatch(input, ctx));

  return () => {
    stopInputAttentionWatch();
    stopUsageBackgroundRefresh();
    stopSessionSearchIndex();
    stopEventLoopLagMonitor();
    restoreNotificationSender();
    closeAllActiveSubscriptions();
    clearServerDedupeState();
    clearHealthMonitorState();
    clearLiveChatDetailCache();
    clearUsageDashboardCache();
  };
}
