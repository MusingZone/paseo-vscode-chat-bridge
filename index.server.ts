import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clearServerDedupeState,
  handleAnswerInput,
  handleConfirmTool,
  handleCreateChat,
  handleEditPendingMessage,
  handleGetAgyRunProgress,
  handleGetBridgeSettings,
  handleGetChatDraft,
  handleGetComposeDraft,
  handleGetComposeOptions,
  handleGetSessionDetail,
  handleGetUiState,
  handleListSessions,
  handleReleaseActiveClient,
  handleRemovePendingMessage,
  handleSaveBridgeSettings,
  handleSaveChatDraft,
  handleSaveComposeDraft,
  handleSaveUiState,
  handleSendFollowUp,
  handleSetSessionRead,
  handleStopChat,
} from "./server/bridge-handlers";
import { handleFilePreview } from "./server/file-preview";
import {
  clearHealthMonitorState,
  setPaseoPluginNotificationSender,
  type PaseoPluginNotificationSender,
} from "./server/health-monitor";
import {
  closeAllActiveSubscriptions,
  handleChatWatch,
  handleSessionsWatch,
} from "./server/subscriptions";
import {
  buildConfiguredBudgetUsageSource,
  clearUsageDashboardCache,
  handleGetUsageDashboard,
} from "./server/usage-dashboard";
import {
  answerInputRpc,
  chatWatchSub,
  confirmToolRpc,
  createChatRpc,
  editPendingMessageRpc,
  filePreviewRpc,
  getAgyRunProgressRpc,
  getBridgeSettingsRpc,
  getChatDraftRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  getUiStateRpc,
  getUsageDashboardRpc,
  listSessionsRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  saveBridgeSettingsRpc,
  saveChatDraftRpc,
  saveComposeDraftRpc,
  saveUiStateRpc,
  sendFollowUpRpc,
  sessionsWatchSub,
  setSessionReadRpc,
  stopChatRpc,
} from "./shared/contracts";

interface PluginServerContext018 extends PluginServerContext {
  readonly notifications?: {
    readonly send?: PaseoPluginNotificationSender;
  };
}

export default function contribute(server: PluginServerContext) {
  const server018 = server as PluginServerContext018;
  const nativeSend =
    typeof server018.notifications?.send === "function"
      ? server018.notifications.send.bind(server018.notifications)
      : null;
  const restoreNotificationSender = setPaseoPluginNotificationSender(nativeSend);

  server.handle(listSessionsRpc, (input) => handleListSessions(input));
  server.handle(getSessionDetailRpc, (input) => handleGetSessionDetail(input));
  server.handle(getAgyRunProgressRpc, (input) => handleGetAgyRunProgress(input));
  server.handle(getComposeOptionsRpc, (input) => handleGetComposeOptions(input));
  server.handle(createChatRpc, (input) => handleCreateChat(input));
  server.handle(sendFollowUpRpc, (input) => handleSendFollowUp(input));
  server.handle(editPendingMessageRpc, (input) => handleEditPendingMessage(input));
  server.handle(removePendingMessageRpc, (input) => handleRemovePendingMessage(input));
  server.handle(releaseActiveClientRpc, (input) => handleReleaseActiveClient(input));
  server.handle(stopChatRpc, (input) => handleStopChat(input));
  server.handle(answerInputRpc, (input) => handleAnswerInput(input));
  server.handle(confirmToolRpc, (input) => handleConfirmTool(input));
  server.handle(getComposeDraftRpc, () => handleGetComposeDraft());
  server.handle(saveComposeDraftRpc, (input) => handleSaveComposeDraft(input));
  server.handle(getChatDraftRpc, (input) => handleGetChatDraft(input));
  server.handle(saveChatDraftRpc, (input) => handleSaveChatDraft(input));
  server.handle(getUiStateRpc, (input) => handleGetUiState(input));
  server.handle(saveUiStateRpc, (input) => handleSaveUiState(input));
  server.handle(setSessionReadRpc, (input) => handleSetSessionRead(input));
  server.handle(getBridgeSettingsRpc, (input) => handleGetBridgeSettings(input));
  server.handle(saveBridgeSettingsRpc, (input) => handleSaveBridgeSettings(input));
  server.handle(filePreviewRpc, (input) => handleFilePreview(input));
  server.handle(getUsageDashboardRpc, (input, ctx) =>
    handleGetUsageDashboard(input, {
      paseo: ctx?.paseo ?? null,
    }),
  );

  if (typeof server.registerUsageSource === "function") {
    server.registerUsageSource(buildConfiguredBudgetUsageSource());
  }

  server.handle(sessionsWatchSub, (input, ctx) => handleSessionsWatch(input, ctx));
  server.handle(chatWatchSub, (input, ctx) => handleChatWatch(input, ctx));

  return () => {
    restoreNotificationSender();
    closeAllActiveSubscriptions();
    clearServerDedupeState();
    clearHealthMonitorState();
    clearUsageDashboardCache();
  };
}
