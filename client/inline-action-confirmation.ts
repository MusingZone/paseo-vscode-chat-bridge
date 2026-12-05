import { useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_INLINE_CONFIRMATION_MS = 5_000;

export function useInlineActionConfirmation<Action extends string>({
  resetKey,
  timeoutMs = DEFAULT_INLINE_CONFIRMATION_MS,
}: {
  resetKey: string;
  timeoutMs?: number;
}): {
  armedAction: Action | null;
  isArmed: (action: Action) => boolean;
  request: (action: Action) => boolean;
  clear: () => void;
} {
  const [armedAction, setArmedAction] = useState<Action | null>(null);
  const armedRef = useRef<Action | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    armedRef.current = null;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArmedAction(null);
  }, []);

  const request = useCallback(
    (action: Action): boolean => {
      if (armedRef.current === action) {
        clear();
        return true;
      }
      armedRef.current = action;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      setArmedAction(action);
      timerRef.current = setTimeout(() => {
        armedRef.current = null;
        timerRef.current = null;
        setArmedAction(null);
      }, timeoutMs);
      (timerRef.current as { unref?: () => void })?.unref?.();
      return false;
    },
    [clear, timeoutMs],
  );

  useEffect(() => {
    clear();
  }, [resetKey, clear]);

  useEffect(() => clear, [clear]);

  return {
    armedAction,
    isArmed: (action: Action) => armedAction === action,
    request,
    clear,
  };
}
