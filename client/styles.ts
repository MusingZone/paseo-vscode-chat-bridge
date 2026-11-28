import type { PluginTheme } from "@getpaseo/plugin";
import { Platform } from "react-native";
import type { StatusKey } from "../shared/contracts";

export const MIN_TOUCH_TARGET = 44;

export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

export function statusColor(key: StatusKey, theme: PluginTheme): string {
  switch (key) {
    case "input":
      return theme.colors.statusWarning;
    case "running":
      return theme.colors.accent;
    case "error":
      return theme.colors.statusDanger;
    case "idle":
    default:
      return theme.colors.foregroundMuted;
  }
}

export function createClientRequestId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}
