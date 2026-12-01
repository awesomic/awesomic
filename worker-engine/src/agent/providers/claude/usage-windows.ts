import {
  isProviderResetUnixSeconds,
  type ProviderRateLimitWindow,
  type ProviderUsageWindows,
} from "@/integrations/provider-subscription-contract.ts";

/**
 * The two Claude subscription windows the account card shows, by the key Claude
 * Code reports them under, with the wire slot and length each maps to. Named
 * members only: a per-model or overage window (`seven_day_opus`, `overage`, …)
 * is not one of these and is ignored rather than shown under a wrong label.
 */
const CLAUDE_USAGE_WINDOWS = {
  five_hour: { slot: "primary", minutes: 300 },
  seven_day: { slot: "secondary", minutes: 10_080 },
} as const;

type ClaudeUsageWindowKey = keyof typeof CLAUDE_USAGE_WINDOWS;

function isClaudeUsageWindowKey(value: unknown): value is ClaudeUsageWindowKey {
  return value === "five_hour" || value === "seven_day";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Claude Code reports utilization as a fraction (above 1 once the limit is passed) and resets in unix seconds. */
function usageWindow(
  key: ClaudeUsageWindowKey,
  utilization: unknown,
  resetsAt: unknown,
): ProviderRateLimitWindow | null {
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) return null;
  if (!isProviderResetUnixSeconds(resetsAt)) return null;
  return {
    used_percent: Math.min(100, Math.round(utilization * 100)),
    window_duration_mins: CLAUDE_USAGE_WINDOWS[key].minutes,
    resets_at: resetsAt,
  };
}

/**
 * Reads the 5-hour and weekly usage out of one `rate_limit_event.rate_limit_info`.
 * Claude Code puts every window it knows in `unifiedWindows` (from the
 * `anthropic-ratelimit-unified-*` response headers); the SDK typings omit that
 * field, so it is parsed from unknown. Without it, the top-level
 * `utilization`/`resetsAt` describe the one window named by `rateLimitType`.
 * Returns only the windows it could validate.
 */
export function parseClaudeUsageWindows(info: unknown): Partial<ProviderUsageWindows> {
  if (!isRecord(info)) return {};
  const windows: Partial<ProviderUsageWindows> = {};
  const unified = info.unifiedWindows;
  if (isRecord(unified)) {
    for (const key of Object.keys(CLAUDE_USAGE_WINDOWS) as ClaudeUsageWindowKey[]) {
      const reported = unified[key];
      const window = isRecord(reported) ? usageWindow(key, reported.utilization, reported.resetsAt) : null;
      if (window) windows[CLAUDE_USAGE_WINDOWS[key].slot] = window;
    }
  }
  const named = info.rateLimitType;
  if (isClaudeUsageWindowKey(named) && !windows[CLAUDE_USAGE_WINDOWS[named].slot]) {
    const window = usageWindow(named, info.utilization, info.resetsAt);
    if (window) windows[CLAUDE_USAGE_WINDOWS[named].slot] = window;
  }
  return windows;
}
