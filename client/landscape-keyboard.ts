import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { LandscapeKeyboardMode } from "../shared/contracts";
import { getUiStateRpc } from "../shared/contracts";

export const DEFAULT_LANDSCAPE_KEYBOARD_MODE: LandscapeKeyboardMode = "focus";

export function normalizeLandscapeKeyboardMode(value: unknown): LandscapeKeyboardMode {
  return value === "compact" || value === "legacy" || value === "focus"
    ? value
    : DEFAULT_LANDSCAPE_KEYBOARD_MODE;
}

export function resolveLandscapeFollowUpMode(opts: {
  preference: LandscapeKeyboardMode;
  shortWideViewport: boolean;
  keyboardActive: boolean;
  composerOpen: boolean;
  inputFocused: boolean;
}): LandscapeKeyboardMode | "inactive" {
  if (
    !opts.shortWideViewport ||
    !opts.keyboardActive ||
    !opts.composerOpen ||
    !opts.inputFocused
  ) {
    return "inactive";
  }
  return opts.preference;
}

export function resolveLandscapeKeyboardBottomPadding(opts: {
  mode: LandscapeKeyboardMode | "inactive";
  keyboardVisible: boolean;
  keyboardHeight: number;
}): number {
  if (
    opts.mode === "inactive" ||
    opts.mode === "legacy" ||
    !opts.keyboardVisible
  ) {
    return 0;
  }
  return Math.max(
    0,
    Number.isFinite(opts.keyboardHeight) ? Math.round(opts.keyboardHeight) : 0,
  );
}

export function useLandscapeKeyboardModePreference(
  override?: LandscapeKeyboardMode,
): LandscapeKeyboardMode {
  const fetchUiState = useRpc(getUiStateRpc);
  const query = useQuery({
    queryKey: ["vsc-mobile-ui-preferences"],
    queryFn: () => fetchUiState({}),
    staleTime: 60_000,
    retry: false,
  });
  return normalizeLandscapeKeyboardMode(
    override ?? query.data?.state?.landscapeKeyboardMode,
  );
}
