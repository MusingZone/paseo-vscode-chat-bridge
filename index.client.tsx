import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import {
  buildNotificationOpenScreenInput,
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

function VscodeChatsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const open = useCallback(() => {
    openScreen({ screenId: "chats" });
  }, [openScreen]);

  return (
    <SidebarRow
      icon="MessageSquareCode"
      label="VS Code 对话"
      active={currentScreen?.screenId === "chats"}
      onPress={open}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "chats",
    title: "VS Code 对话",
    Component: VscodeChatsScreen,
  });

  client.addSidebarHeaderItem({
    id: "chats",
    title: "VS Code 对话",
    Component: VscodeChatsSidebarItem,
  });

  client.addWorkspacePanel({
    id: "chats",
    title: "VS Code 对话",
    icon: "Code2",
    locations: ["workspace", "explorer"],
    Component: VscodeChatsPanel,
  });

  client.addCommandCenterItem({
    id: "open-vscode-chats",
    title: "打开 VS Code 对话",
    icon: "MessageSquareCode",
    keywords: ["vscode", "vsc", "chat", "copilot", "对话"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "chats" });
    },
  });

  client.addCommandCenterItem({
    id: "new-vscode-chat",
    title: "新建 VS Code 对话",
    icon: "Plus",
    keywords: ["vscode", "vsc", "new", "新建", "对话"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "chats", params: { compose: "1" } });
    },
  });

  client.addCommandCenterItem({
    id: "open-vscode-chats-panel",
    title: "在标签页打开 VS Code 对话",
    icon: "Code2",
    keywords: ["vscode", "vsc", "panel", "tab", "对话"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("chats");
    },
  });

  const client018 = client as PluginClientContext018;
  const removeNotificationOpen =
    typeof client018.onNotificationOpen === "function"
      ? client018.onNotificationOpen(({ event, openScreen }) => {
          openScreen(buildNotificationOpenScreenInput(event));
        })
      : null;

  return () => {
    removeNotificationOpen?.();
  };
}
