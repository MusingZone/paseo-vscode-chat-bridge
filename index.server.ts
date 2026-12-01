import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clearServerDedupeState,
  handleAnswerInput,
  handleConfirmTool,
  handleCreateChat,
  handleEditPendingMessage,
  handleGetAgyRunProgress,
  handleGetChatDraft,
  handleGetComposeDraft,
  handleGetComposeOptions,
  handleGetSessionDetail,
  handleGetUiState,
  handleListSessions,
  handleReleaseActiveClient,
  handleRemovePendingMessage,
  handleSaveChatDraft,
  handleSaveComposeDraft,
  handleSaveUiState,
  handleSendFollowUp,
  handleStopChat,
} from "./server/bridge-handlers";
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
  answerInputRpc,
  chatWatchSub,
  confirmToolRpc,
  createChatRpc,
  editPendingMessageRpc,
  getAgyRunProgressRpc,
  getChatDraftRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  getUiStateRpc,
  listSessionsRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  saveChatDraftRpc,
  saveComposeDraftRpc,
  saveUiStateRpc,
  sendFollowUpRpc,
  sessionsWatchSub,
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

  server.handle(sessionsWatchSub, (input, ctx) => handleSessionsWatch(input, ctx));
  server.handle(chatWatchSub, (input, ctx) => handleChatWatch(input, ctx));

  return () => {
    restoreNotificationSender();
    closeAllActiveSubscriptions();
    clearServerDedupeState();
    clearHealthMonitorState();
  };
}
