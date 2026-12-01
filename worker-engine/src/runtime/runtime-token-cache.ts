/**
 * Small in-process cache for minted runtime tokens, keyed by (serverId,
 * audience). Dev-server status polls run every ~2s per viewer; minting a fresh
 * `runtime_tokens` row on each would write ~86k rows/day/viewer. A cached token
 * is reused until it is within `REFRESH_BEFORE_MS` of expiry, then re-minted.
 *
 * Revocation safety: the DB-backed `tokenStore.verify` at the gateway/runner is
 * the sole revocation gate — a cached token whose row was revoked (suspend /
 * teardown) still fails closed there (and a suspended server's preview 503s on
 * the status check before verify even runs). This cache is a per-worker
 * optimization only, never a bypass. `evict()` additionally drops an entry when a
 * cached token is rejected with 401 downstream, so a worker stops re-handing a
 * dead token instead of waiting out its TTL.
 */

import type { IssueRuntimeTokenInput, RuntimeTokenStore } from "./runtime-token-store.ts";

const REFRESH_BEFORE_MS = 5 * 60 * 1000;

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

export class RuntimeTokenCache {
  private readonly entries = new Map<string, CachedToken>();

  constructor(
    private readonly store: Pick<RuntimeTokenStore, "issue">,
    private readonly nowMs: () => number = Date.now,
  ) {}

  private key(serverId: string, audience: string): string {
    return `${serverId}:${audience}`;
  }

  /** Return a cached token with comfortable TTL headroom, else mint + cache one. */
  async getOrIssue(input: IssueRuntimeTokenInput): Promise<string> {
    const key = this.key(input.serverId, input.audience);
    const cached = this.entries.get(key);
    if (cached && cached.expiresAtMs - this.nowMs() > REFRESH_BEFORE_MS) return cached.token;
    const issued = await this.store.issue(input);
    this.entries.set(key, { token: issued.token, expiresAtMs: issued.expiresAt.getTime() });
    return issued.token;
  }

  /** Drop cached tokens for a server (all audiences, or one) after revoke / 401. */
  evict(serverId: string, audience?: string): void {
    if (audience) {
      this.entries.delete(this.key(serverId, audience));
      return;
    }
    const prefix = `${serverId}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}
