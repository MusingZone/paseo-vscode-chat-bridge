import { isHermeticTestRuntime } from "#bridge/runtime";
import {
  readConfiguredUsageSources,
  refreshDueCardFileSourceInBackground,
  resolveCardFileRefreshTiming,
  type ConfiguredUsageSourceSpec,
} from "./usage-dashboard";

const INITIAL_CHECK_DELAY_MS = 5_000;
const MIN_RETRY_DELAY_MS = 60_000;
const MAX_BACKOFF_DELAY_MS = 6 * 3600_000;
const EXTERNAL_BUSY_DELAY_MS = 150_000;

export function computeUsageBackgroundRefreshBackoffMs(
  spec: ConfiguredUsageSourceSpec,
  failureCount: number,
  nowMs = Date.now(),
  knownRefreshAfterMs?: number,
): number {
  const baseMs = Math.max(
    MIN_RETRY_DELAY_MS,
    knownRefreshAfterMs ??
      resolveCardFileRefreshTiming(spec, nowMs).refreshAfterMs,
  );
  const exponent = Math.max(0, Math.min(6, Math.floor(failureCount)));
  return Math.min(
    Math.max(MAX_BACKOFF_DELAY_MS, baseMs),
    baseMs * Math.pow(2, exponent),
  );
}

function scheduleDelayMs(
  rawMs: number,
  runIndex: number,
): number {
  if (!Number.isFinite(rawMs)) return MAX_BACKOFF_DELAY_MS;
  const jitterMs = (runIndex % 5) * 1_000;
  return Math.max(
    1_000,
    Math.min(MAX_BACKOFF_DELAY_MS, Math.floor(rawMs) + jitterMs),
  );
}

function refreshErrorCode(error: unknown): string {
  const raw =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : error instanceof Error
        ? error.name
        : "";
  const safe = raw.replace(/[^A-Za-z0-9_.-]/g, "");
  return safe ? safe.slice(0, 80) : "unknown";
}

export function startUsageBackgroundRefresh(): () => void {
  if (isHermeticTestRuntime()) return () => {};
  const specs = readConfiguredUsageSources().filter(
    (spec) =>
      spec.enabled !== false &&
      spec.kind === "card_file" &&
      spec.backgroundRefresh === true &&
      Boolean(spec.refreshCommand?.length),
  );
  if (specs.length === 0) return () => {};
  console.info(
    `[vscode-chat-bridge] usage_background_refresh enabled sources=${specs.length}`,
  );

  let stopped = false;
  const tasks = specs.map((spec, index) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failureCount = 0;
    let running = false;

    const schedule = (delayMs: number) => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void tick();
      }, scheduleDelayMs(delayMs, index));
      timer.unref?.();
    };

    const tick = async () => {
      if (stopped || running) return;
      running = true;
      try {
        const result = await refreshDueCardFileSourceInBackground(spec);
        if (result.kind === "not_due") {
          failureCount = 0;
          schedule(result.nextDueInMs);
          return;
        }
        if (result.kind === "throttled") {
          schedule(result.retryAfterMs);
          return;
        }
        if (result.result.ok) {
          failureCount = 0;
          schedule(result.nextDueInMs);
          return;
        }
        if (result.result.kind === "busy") {
          schedule(EXTERNAL_BUSY_DELAY_MS);
          return;
        }
        failureCount += 1;
        schedule(
          computeUsageBackgroundRefreshBackoffMs(
            spec,
            failureCount,
            Date.now(),
            result.nextDueInMs,
          ),
        );
      } catch (error) {
        failureCount += 1;
        console.warn(
          `[vscode-chat-bridge] usage_background_refresh_error source_index=${index} code=${refreshErrorCode(error)}`,
        );
        schedule(computeUsageBackgroundRefreshBackoffMs(spec, failureCount));
      } finally {
        running = false;
      }
    };

    schedule(INITIAL_CHECK_DELAY_MS + index * 1_000);
    return () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
  });

  return () => {
    stopped = true;
    for (const stopTask of tasks) stopTask();
  };
}
