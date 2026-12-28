import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, type ComponentType } from "react";
import { bridgeMessages, useBridgeTranslation } from "./client/i18n";
import { OperationToastProvider } from "./client/operation-toast";
import {
  AutoTasksPanel,
  AutoTasksScreen,
  AutoTasksSidebarItem,
  buildAutoTasksNotificationOpenScreenInput,
} from "./client/auto-tasks";
import {
  setArchivedChatsOpener,
  VscodeBridgeSettingsScreen,
} from "./client/settings-screen";
import { UsageDashboardPanel, UsageDashboardScreen } from "./client/usage-dashboard";
import {
  PcFilesScreen,
  setPcFilesChatOpener,
} from "./client/pc-files-screen";
import {
  buildNotificationOpenScreenInput,
  setPluginSettingsOpener,
  VscodeChatsPanel,
  VscodeChatsScreen,
  type PluginNotificationOpenEventLike,
} from "./client/workspace-shell";

interface PluginNotificationOpenContext018 {
  readonly event: PluginNotificationOpenEventLike;
  readonly openScreen: (input: { screenId: string; params?: Record<string, string> }) => void;
}

interface PluginClientContext018 extends PluginClientContext {
  readonly onNotificationOpen?: (
    handler: (ctx: PluginNotificationOpenContext018) => void | Promise<void>,
  ) => () => void;
}

type OperationToastHostProps = {
  theme: PluginTheme;
  layout: {
    compact: boolean;
    platform: "ios" | "android" | "web";
  };
};

function withOperationToastHost<Props extends OperationToastHostProps>(
  Component: ComponentType<Props>,
): ComponentType<Props> {
  const stableCompact = (props: Props) =>
    props.layout.platform !== "web" || props.layout.compact;
  function OperationToastHost(props: Props) {
    return (
      <OperationToastProvider
        theme={props.theme}
        compact={stableCompact(props)}
        platform={props.layout.platform}
      >
        <Component {...props} />
      </OperationToastProvider>
    );
  }
  OperationToastHost.displayName = `OperationToastHost(${Component.displayName ?? Component.name ?? "Component"})`;
  return OperationToastHost;
}

const VscodeChatsScreenWithToasts = withOperationToastHost(VscodeChatsScreen);
const VscodeChatsPanelWithToasts = withOperationToastHost(VscodeChatsPanel);
const VscodeUsageScreenWithToasts = withOperationToastHost(UsageDashboardScreen);
const VscodeUsagePanelWithToasts = withOperationToastHost(UsageDashboardPanel);
const VscodePcFilesScreenWithToasts = withOperationToastHost(PcFilesScreen);
const VscodeSettingsScreenWithToasts = withOperationToastHost(VscodeBridgeSettingsScreen);
const AutoTasksScreenWithToasts = withOperationToastHost(AutoTasksScreen);
const AutoTasksPanelWithToasts = withOperationToastHost(AutoTasksPanel);

function VscodeChatsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useBridgeTranslation();
  const open = useCallback(() => {
    openScreen({ screenId: "chats" });
  }, [openScreen]);

  return (
    <SidebarRow
      icon="MessageSquareCode"
      label={t("app.title")}
      active={currentScreen?.screenId === "chats"}
      onPress={open}
    />
  );
}

function VscodeUsageSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useBridgeTranslation();
  const open = useCallback(() => {
    openScreen({ screenId: "usage" });
  }, [openScreen]);

  return (
    <SidebarRow
      icon="BarChart3"
      label={t("app.usageTitle")}
      active={currentScreen?.screenId === "usage"}
      onPress={open}
    />
  );
}

function PcFilesSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useBridgeTranslation();
  const open = useCallback(() => {
    openScreen({ screenId: "pc-files" });
  }, [openScreen]);
  return (
    <SidebarRow
      icon="Files"
      label={t("app.filesTitle")}
      active={currentScreen?.screenId === "pc-files"}
      onPress={open}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  const canOpenSettings =
    typeof client.addSettingsScreen === "function" && typeof client.openSettings === "function";
  if (typeof client.addSettingsScreen === "function") {
    const removeSettings = client.addSettingsScreen({
      id: "settings",
      title: bridgeMessages.message("app.settingsTitle"),
      icon: "SlidersHorizontal",
      Component: VscodeSettingsScreenWithToasts,
    });
    if (typeof removeSettings === "function") cleanups.push(removeSettings);
  }

  const restoreSettingsOpener = setPluginSettingsOpener(
    canOpenSettings ? () => client.openSettings("settings") : null,
  );
  cleanups.push(restoreSettingsOpener);
  const restoreArchivedOpener = setArchivedChatsOpener(
    () => client.openScreen({ screenId: "chats", params: { filter: "archived" } }),
  );
  cleanups.push(restoreArchivedOpener);
  const restorePcFilesChatOpener = setPcFilesChatOpener((sessionUri) =>
    client.openScreen({ screenId: "chats", params: { session: sessionUri } }),
  );
  cleanups.push(restorePcFilesChatOpener);

  const removeScreen = client.addScreen({
    id: "chats",
    title: bridgeMessages.message("app.title"),
    Component: VscodeChatsScreenWithToasts,
  });
  if (typeof removeScreen === "function") cleanups.push(removeScreen);

  const removeSidebar = client.addSidebarHeaderItem({
    id: "chats",
    title: bridgeMessages.message("app.title"),
    Component: VscodeChatsSidebarItem,
  });
  if (typeof removeSidebar === "function") cleanups.push(removeSidebar);

  const removeAutoTasksScreen = client.addScreen({
    id: "auto-tasks",
    title: bridgeMessages.message("app.autoTasksTitle"),
    Component: AutoTasksScreenWithToasts,
  });
  if (typeof removeAutoTasksScreen === "function") cleanups.push(removeAutoTasksScreen);

  const removeAutoTasksSidebar = client.addSidebarHeaderItem({
    id: "auto-tasks",
    title: bridgeMessages.message("app.autoTasksTitle"),
    Component: AutoTasksSidebarItem,
  });
  if (typeof removeAutoTasksSidebar === "function") cleanups.push(removeAutoTasksSidebar);

  const removeAutoTasksPanel = client.addWorkspacePanel({
    id: "auto-tasks",
    title: bridgeMessages.message("app.autoTasksTitle"),
    icon: "ListChecks",
    locations: ["workspace", "explorer"],
    Component: AutoTasksPanelWithToasts,
  });
  if (typeof removeAutoTasksPanel === "function") cleanups.push(removeAutoTasksPanel);

  const removePanel = client.addWorkspacePanel({
    id: "chats",
    title: bridgeMessages.message("app.title"),
    icon: "Code2",
    locations: ["workspace", "explorer"],
    Component: VscodeChatsPanelWithToasts,
  });
  if (typeof removePanel === "function") cleanups.push(removePanel);

  const removeUsageScreen = client.addScreen({
    id: "usage",
    title: bridgeMessages.message("app.usageTitle"),
    Component: VscodeUsageScreenWithToasts,
  });
  if (typeof removeUsageScreen === "function") cleanups.push(removeUsageScreen);

  const removeUsageSidebar = client.addSidebarHeaderItem({
    id: "usage",
    title: bridgeMessages.message("app.usageTitle"),
    Component: VscodeUsageSidebarItem,
  });
  if (typeof removeUsageSidebar === "function") cleanups.push(removeUsageSidebar);

  const removeUsagePanel = client.addWorkspacePanel({
    id: "usage",
    title: bridgeMessages.message("app.usageTitle"),
    icon: "BarChart3",
    locations: ["workspace", "explorer"],
    Component: VscodeUsagePanelWithToasts,
  });
  if (typeof removeUsagePanel === "function") cleanups.push(removeUsagePanel);

  const removePcFilesScreen = client.addScreen({
    id: "pc-files",
    title: bridgeMessages.message("app.filesTitle"),
    Component: VscodePcFilesScreenWithToasts,
  });
  if (typeof removePcFilesScreen === "function") cleanups.push(removePcFilesScreen);

  const removePcFilesSidebar = client.addSidebarHeaderItem({
    id: "pc-files",
    title: bridgeMessages.message("app.filesTitle"),
    Component: PcFilesSidebarItem,
  });
  if (typeof removePcFilesSidebar === "function") cleanups.push(removePcFilesSidebar);

  const removeOpenCmd = client.addCommandCenterItem({
    id: "open-vscode-chats",
    title: bridgeMessages.message("commands.openChats"),
    icon: "MessageSquareCode",
    keywords: ["vscode", "vsc", "chat", "copilot", "对话"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "chats" });
    },
  });
  if (typeof removeOpenCmd === "function") cleanups.push(removeOpenCmd);

  const removeNewCmd = client.addCommandCenterItem({
    id: "new-vscode-chat",
    title: bridgeMessages.message("commands.newChat"),
    icon: "Plus",
    keywords: ["vscode", "vsc", "new", "新建", "对话"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "chats", params: { compose: "1" } });
    },
  });
  if (typeof removeNewCmd === "function") cleanups.push(removeNewCmd);

  const removePanelCmd = client.addCommandCenterItem({
    id: "open-vscode-chats-panel",
    title: bridgeMessages.message("commands.openPanel"),
    icon: "Code2",
    keywords: ["vscode", "vsc", "panel", "tab", "对话"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("chats");
    },
  });
  if (typeof removePanelCmd === "function") cleanups.push(removePanelCmd);

  const removeUsageCmd = client.addCommandCenterItem({
    id: "open-vscode-usage",
    title: bridgeMessages.message("commands.openUsage"),
    icon: "BarChart3",
    keywords: ["vscode", "vsc", "usage", "quota", "allowance", "token", "用量", "额度", "看板"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "usage" });
    },
  });
  if (typeof removeUsageCmd === "function") cleanups.push(removeUsageCmd);

  const removeUsagePanelCmd = client.addCommandCenterItem({
    id: "open-vscode-usage-panel",
    title: bridgeMessages.message("commands.openUsagePanel"),
    icon: "BarChart3",
    keywords: ["vscode", "vsc", "usage", "quota", "panel", "tab", "用量", "额度", "看板"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("usage");
    },
  });
  if (typeof removeUsagePanelCmd === "function") cleanups.push(removeUsagePanelCmd);

  const removePcFilesCmd = client.addCommandCenterItem({
    id: "open-pc-files",
    title: bridgeMessages.message("commands.openFiles"),
    icon: "Files",
    keywords: ["file", "path", "folder", "browse", "电脑文件", "打开文件", "路径"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "pc-files" });
    },
  });
  if (typeof removePcFilesCmd === "function") cleanups.push(removePcFilesCmd);

  const removeAutoTasksCmd = client.addCommandCenterItem({
    id: "open-auto-tasks",
    title: bridgeMessages.message("commands.openAutoTasks"),
    icon: "ListChecks",
    keywords: ["auto", "tasks", "automation", "status", "自动任务", "状态"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "auto-tasks" });
    },
  });
  if (typeof removeAutoTasksCmd === "function") cleanups.push(removeAutoTasksCmd);

  const removeAutoTasksPanelCmd = client.addCommandCenterItem({
    id: "open-auto-tasks-panel",
    title: bridgeMessages.message("commands.openAutoTasksPanel"),
    icon: "ListChecks",
    keywords: ["auto", "tasks", "automation", "status", "自动任务", "状态", "panel", "tab"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("auto-tasks");
    },
  });
  if (typeof removeAutoTasksPanelCmd === "function") cleanups.push(removeAutoTasksPanelCmd);

  if (canOpenSettings) {
    const removeSettingsCmd = client.addCommandCenterItem({
      id: "open-vscode-settings",
      title: bridgeMessages.message("commands.openSettings"),
      icon: "SlidersHorizontal",
      keywords: ["vscode", "vsc", "settings", "model", "default", "设置", "模型"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("settings");
      },
    });
    if (typeof removeSettingsCmd === "function") cleanups.push(removeSettingsCmd);
  }

  const client018 = client as PluginClientContext018;
  const removeNotificationOpen =
    typeof client018.onNotificationOpen === "function"
      ? client018.onNotificationOpen(({ event, openScreen }) => {
          openScreen(
            buildAutoTasksNotificationOpenScreenInput(event)
              ?? buildNotificationOpenScreenInput(event),
          );
        })
      : null;
  if (typeof removeNotificationOpen === "function") cleanups.push(removeNotificationOpen);

  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
  };
}
