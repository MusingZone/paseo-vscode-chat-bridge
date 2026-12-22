import { useEffect, useLayoutEffect, useRef } from "react";
import { AppState } from "react-native";
import type { ModelCatalogStatus } from "../shared/contracts";

export const MODEL_CATALOG_DAILY_REFRESH_MS = 24 * 60 * 60 * 1000;
export const MODEL_CATALOG_RESUME_COOLDOWN_MS = 60 * 1000;

export function shouldRefreshModelCatalogOnResume(params: {
  nowMs: number;
  lastRefreshAttemptMs: number;
  cooldownMs?: number;
}): boolean {
  const cooldownMs = params.cooldownMs ?? MODEL_CATALOG_RESUME_COOLDOWN_MS;
  return (
    Number.isFinite(params.nowMs) &&
    Number.isFinite(params.lastRefreshAttemptMs) &&
    params.nowMs - params.lastRefreshAttemptMs >= Math.max(0, cooldownMs)
  );
}

export function summarizeModelCatalog(status: ModelCatalogStatus): {
  observedAt: string;
  providerCount: number;
  advertisedCount: number;
  policyEligibleCount: number;
  policyBlockedCount: number;
  requestedProvider: string;
  blockedExamples: string;
} {
  const current =
    status.providers.find(
      (provider) =>
        provider.provider.toLowerCase() === status.requestedProvider.toLowerCase(),
    ) ?? null;
  return {
    observedAt: status.observedAt.replace("T", " ").slice(0, 16),
    providerCount: status.providers.length,
    advertisedCount: status.advertisedCount,
    policyEligibleCount: status.policyEligibleCount,
    policyBlockedCount: status.policyBlockedCount,
    requestedProvider: current?.displayName || current?.provider || status.requestedProvider,
    blockedExamples:
      current?.policyBlockedExamples
        .slice(0, 3)
        .map((model) =>
          model.name === model.id ? model.name : `${model.name} (${model.id})`,
        )
        .join(", ") ?? "",
  };
}

export function useModelCatalogAutoRefresh(input: {
  enabled: boolean;
  refetch: () => Promise<unknown> | unknown;
}): void {
  const refetchRef = useRef(input.refetch);
  const enabledRef = useRef(input.enabled);
  const lastAttemptAtMsRef = useRef(Date.now());
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    refetchRef.current = input.refetch;
    enabledRef.current = input.enabled;
  }, [input.enabled, input.refetch]);

  useEffect(() => {
    mountedRef.current = true;
    if (typeof AppState?.addEventListener !== "function") {
      return () => {
        mountedRef.current = false;
      };
    }
    let previous = AppState.currentState ?? "active";
    const subscription = AppState.addEventListener("change", (next) => {
      const resumed =
        (previous === "background" || previous === "inactive") &&
        next === "active";
      previous = next;
      if (
        !resumed ||
        !enabledRef.current ||
        !mountedRef.current ||
        !shouldRefreshModelCatalogOnResume({
          nowMs: Date.now(),
          lastRefreshAttemptMs: lastAttemptAtMsRef.current,
        })
      ) {
        return;
      }
      lastAttemptAtMsRef.current = Date.now();
      void Promise.resolve(refetchRef.current()).catch(() => {
        // The owning query exposes the refresh failure; this hook must not emit
        // a second notification or a success-shaped fallback.
      });
    });
    return () => {
      mountedRef.current = false;
      subscription?.remove?.();
    };
  }, []);
}
