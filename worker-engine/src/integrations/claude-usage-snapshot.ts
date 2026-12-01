import {
  isProviderRateLimitWindow,
  type ProviderRateLimitWindow,
  type ProviderUsageWindows,
} from "./provider-subscription-contract.ts";

/**
 * Claude exposes a subscription's usage only to its own client, during a turn
 * (Claude Code's `rate_limit_event`), so Agent Settings shows the last report a
 * personal turn saw. Kept a day past the weekly window so the weekly line
 * survives a quiet week.
 */
export const CLAUDE_USAGE_SNAPSHOT_TTL_MS = 8 * 24 * 60 * 60 * 1_000;
const KEY_PREFIX = "provider-subscription:claude-usage";

export interface ClaudeUsageSnapshot extends ProviderUsageWindows {
  /** ISO time the turn received this report. */
  observed_at: string;
}

interface SnapshotRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, px: "PX", ttlMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

interface SnapshotAccount {
  /** The account owner: the remaining-usage route reads with the signed-in owner's id. */
  userId: string;
  accountId: string;
  /** A reconnect starts a new epoch, so an earlier connection's report is never shown for it. */
  authEpoch: string;
}

function snapshotKey(account: SnapshotAccount): string {
  return `${KEY_PREFIX}:${account.userId}:${account.accountId}:${account.authEpoch}`;
}

function parseSnapshot(value: string): ClaudeUsageSnapshot | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const primary = parsed.primary ?? null;
    const secondary = parsed.secondary ?? null;
    const observedAt = parsed.observed_at;
    if (primary !== null && !isProviderRateLimitWindow(primary)) return null;
    if (secondary !== null && !isProviderRateLimitWindow(secondary)) return null;
    if (primary === null && secondary === null) return null;
    if (typeof observedAt !== "string" || Number.isNaN(Date.parse(observedAt))) return null;
    return { primary, secondary, observed_at: new Date(observedAt).toISOString() };
  } catch {
    return null;
  }
}

export function createClaudeUsageSnapshotStore(redis: SnapshotRedis) {
  /**
   * A report may name only one window (a CLI without `unifiedWindows`), so it
   * merges per window: a reported window replaces the saved one, and an
   * unreported one keeps the saved one until its reset passes. An unreadable
   * saved report is treated as none, so the new report is still saved.
   */
  async function record(input: SnapshotAccount & { windows: ProviderUsageWindows; observedAt?: Date }): Promise<void> {
    if (!input.windows.primary && !input.windows.secondary) return;
    const observedAt = input.observedAt ?? new Date();
    const stored = await read(input).catch(() => null);
    const stillOpen = (window: ProviderRateLimitWindow | null) =>
      window && window.resets_at * 1_000 > observedAt.getTime() ? window : null;
    const snapshot: ClaudeUsageSnapshot = {
      primary: input.windows.primary ?? stillOpen(stored?.primary ?? null),
      secondary: input.windows.secondary ?? stillOpen(stored?.secondary ?? null),
      observed_at: observedAt.toISOString(),
    };
    await redis.set(snapshotKey(input), JSON.stringify(snapshot), "PX", CLAUDE_USAGE_SNAPSHOT_TTL_MS);
  }

  async function read(account: SnapshotAccount): Promise<ClaudeUsageSnapshot | null> {
    const stored = await redis.get(snapshotKey(account));
    return stored ? parseSnapshot(stored) : null;
  }

  async function clear(account: SnapshotAccount): Promise<void> {
    await redis.del(snapshotKey(account));
  }

  return { record, read, clear };
}

export type ClaudeUsageSnapshotStore = ReturnType<typeof createClaudeUsageSnapshotStore>;
