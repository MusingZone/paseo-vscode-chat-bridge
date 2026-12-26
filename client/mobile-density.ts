import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { MobileDensity } from "../shared/contracts";
import { getUiStateRpc } from "../shared/contracts";

export const DEFAULT_MOBILE_DENSITY: MobileDensity = "balanced";

export function normalizeMobileDensity(value: unknown): MobileDensity {
  return value === "compact" || value === "conservative" || value === "balanced"
    ? value
    : DEFAULT_MOBILE_DENSITY;
}

export function useMobileDensityPreference(override?: MobileDensity): MobileDensity {
  const fetchUiState = useRpc(getUiStateRpc);
  const query = useQuery({
    queryKey: ["vsc-mobile-ui-preferences"],
    queryFn: () => fetchUiState({}),
    staleTime: 60_000,
    retry: false,
  });
  return normalizeMobileDensity(override ?? query.data?.state?.mobileDensity);
}
