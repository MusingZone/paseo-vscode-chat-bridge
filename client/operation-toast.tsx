import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  useToast as useHostToast,
  type ToastApi,
  type ToastOptions,
} from "@getpaseo/plugin/client/ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";

type ToastNotice = {
  id: number;
  message: string;
  variant: NonNullable<ToastOptions["variant"]>;
};

const OperationToastContext = createContext<ToastApi | null>(null);

export interface OperationToastProviderProps {
  children?: ReactNode;
  theme: PluginTheme;
  compact: boolean;
  platform?: "ios" | "android" | "web";
}

function toastColor(
  theme: PluginTheme,
  variant: ToastNotice["variant"],
): string {
  switch (variant) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "error":
      return theme.colors.statusDanger;
    case "info":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

function toastIcon(variant: ToastNotice["variant"]): string {
  switch (variant) {
    case "success":
      return "CircleCheck";
    case "warning":
      return "TriangleAlert";
    case "error":
      return "CircleX";
    case "info":
      return "Info";
    default:
      return "MessageCircle";
  }
}

export function OperationToastProvider({
  children,
  theme,
  compact,
  platform = "web",
}: OperationToastProviderProps) {
  const [notice, setNotice] = useState<ToastNotice | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextIdRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const show = useCallback(
    (message: string, options?: ToastOptions) => {
      clearTimer();
      const variant = options?.variant ?? "default";
      const id = nextIdRef.current + 1;
      nextIdRef.current = id;
      setNotice({ id, message, variant });
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setNotice((current) => (current?.id === id ? null : current));
      }, options?.durationMs ?? (variant === "error" ? 4_500 : variant === "warning" ? 3_200 : 2_200));
    },
    [clearTimer],
  );

  const error = useCallback((message: string) => {
    show(message, { variant: "error" });
  }, [show]);

  const api = useMemo<ToastApi>(() => ({ show, error }), [error, show]);
  const mobile = platform !== "web";

  useEffect(() => clearTimer, [clearTimer]);

  return (
    <OperationToastContext.Provider value={api}>
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {children}
        {notice ? (
          <View
            pointerEvents="none"
            testID="vsc-operation-toast-layer"
            style={{
              position: "absolute",
              zIndex: 3000,
              elevation: 3000,
              ...(mobile
                ? {
                    top: compact ? 68 : 64,
                    left: 12,
                    right: 12,
                    alignItems: "center" as const,
                  }
                : {
                    top: 64,
                    right: 18,
                    alignItems: "flex-end" as const,
                  }),
            }}
          >
            <View
              accessibilityLiveRegion="polite"
              accessibilityRole={notice.variant === "error" ? "alert" : "text"}
              testID="vsc-operation-toast"
              style={{
                maxWidth: mobile ? (compact ? 320 : 360) : 420,
                minHeight: 42,
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: toastColor(theme, notice.variant),
                backgroundColor: theme.colors.surface1,
                shadowColor: "#000",
                shadowOpacity: 0.16,
                shadowRadius: 10,
                shadowOffset: { width: 0, height: 4 },
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Icon
                name={toastIcon(notice.variant)}
                size={17}
                color={toastColor(theme, notice.variant)}
              />
              <Text
                numberOfLines={3}
                style={{
                  flex: 1,
                  color: theme.colors.foreground,
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: "500",
                }}
              >
                {notice.message}
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    </OperationToastContext.Provider>
  );
}

export function useOperationToast(): ToastApi {
  const provided = useContext(OperationToastContext);
  const host = useHostToast();
  return provided ?? host;
}
