/**
 * `BrowserStore` on Postgres: the three tables of migration 379. The browser
 * service persists through this and never touches SQL itself. Every method is
 * keyed by the server-derived (project, person) pair; nothing reads another
 * person's session or history.
 */
import type {
  BrowserCookie,
  BrowserHistoryEntry,
  BrowserLoginForStart,
  BrowserLoginSummary,
  BrowserState,
  BrowserStore,
} from "@/browser/service-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import type { BrowserLoginScope } from "@/shared/browser-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactUrlSecrets } from "@/shared/redact-url-secrets.ts";
import { decryptBrowserProfile, encryptBrowserProfile } from "./crypto.ts";
import {
  BrowserLoginSharedByOtherError,
  getBrowserLoginSummary,
  loadLoginsForStart,
  otherMemberSharedLoginOwner,
  sharedLoginRecipients,
  upsertBrowserLogin,
} from "./logins.ts";
import { capBrowserState, stateWithoutSite } from "./state-cap.ts";

const log = createLogger("browser-store");

/** History rows kept per person and project; older visits are trimmed on insert. */
export const BROWSER_HISTORY_MAX_ROWS = 5_000;
/** Most suggestions one history search returns. */
const BROWSER_HISTORY_SEARCH_LIMIT = 8;
const HISTORY_URL_MAX = 4_096;
const HISTORY_TITLE_MAX = 500;

/** The worker's browser store (`BrowserStoreFactories.createStore`). */
export function createBrowserStore(pool: PgPool): PgBrowserStore {
  return new PgBrowserStore(pool);
}

export class PgBrowserStore implements BrowserStore {
  constructor(private readonly pool: PgPool) {}

  async loadState(projectId: string, userId: string): Promise<BrowserState | null> {
    const result = await this.pool.query<{ state_ciphertext: Buffer | null }>(
      "SELECT state_ciphertext FROM browser_profiles WHERE project_id = $1 AND user_id = $2",
      [projectId, userId],
    );
    const sealed = result.rows[0]?.state_ciphertext;
    if (!sealed) return null;
    try {
      return parseState(decryptBrowserProfile({ projectId, userId }, sealed).toString("utf8"));
    } catch (error) {
      // A rotated key or a damaged row: the browser starts signed out instead of not at all.
      log.warn("saved browser state could not be read; the browser starts fresh", {
        project_id: projectId,
        user_id: userId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return null;
    }
  }

  async saveState(projectId: string, userId: string, state: BrowserState): Promise<void> {
    const { json, dropped } = capBrowserState(state);
    if (dropped.cookies > 0 || dropped.local_storage_origins > 0) {
      log.warn("browser state over its size cap; dropped the least needed parts", {
        project_id: projectId,
        user_id: userId,
        dropped_local_storage_origins: dropped.local_storage_origins,
        dropped_cookies: dropped.cookies,
      });
    }
    const sealed = encryptBrowserProfile({ projectId, userId }, Buffer.from(json, "utf8"));
    await this.pool.query(
      `INSERT INTO browser_profiles (project_id, user_id, state_ciphertext)
       VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET state_ciphertext = EXCLUDED.state_ciphertext, updated_at = NOW()`,
      [projectId, userId, sealed],
    );
  }

  async touchActive(projectId: string, userId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO browser_profiles (project_id, user_id) VALUES ($1, $2)
       ON CONFLICT (project_id, user_id) DO UPDATE SET last_active_at = NOW()`,
      [projectId, userId],
    );
  }

  async lastActiveAt(projectId: string): Promise<Date | null> {
    const result = await this.pool.query<{ last: Date | null }>(
      "SELECT MAX(last_active_at) AS last FROM browser_profiles WHERE project_id = $1",
      [projectId],
    );
    const last = result.rows[0]?.last;
    return last ? new Date(last) : null;
  }

  loginsForStart(projectId: string, userId: string): Promise<BrowserLoginForStart[]> {
    return loadLoginsForStart(this.pool, { projectId, userId });
  }

  sharedLoginRecipients(projectId: string, userIds: readonly string[]): Promise<string[]> {
    return sharedLoginRecipients(this.pool, { projectId, userIds });
  }

  /**
   * "Save login" from a tab. Refused when another member shares a login for the
   * same site with this project: the tab then carries their cookies, and a copy
   * would outlive their decision to unshare it.
   */
  async saveLogin(input: {
    projectId: string;
    ownerUserId: string;
    scope: BrowserLoginScope;
    site: string;
    cookies: BrowserCookie[];
  }): Promise<BrowserLoginSummary> {
    const sharedBy = await this.sharedLoginOwner(input.projectId, input.ownerUserId, input.site);
    if (sharedBy) throw new BrowserLoginSharedByOtherError(sharedBy.owner_name);
    const id = await upsertBrowserLogin(this.pool, {
      ownerUserId: input.ownerUserId,
      scopeType: input.scope,
      scopeId: input.scope === "project" ? input.projectId : input.ownerUserId,
      site: input.site,
      cookies: input.cookies,
    });
    const summary = await getBrowserLoginSummary(this.pool, id, input.ownerUserId);
    if (!summary) throw new Error("saveLogin: saved login could not be read back");
    return summary;
  }

  sharedLoginOwner(
    projectId: string,
    userId: string,
    site: string,
  ): Promise<{ owner_user_id: string; owner_name: string | null } | null> {
    return otherMemberSharedLoginOwner(this.pool, { projectId, site, userId });
  }

  async forgetSiteInState(projectId: string, userId: string, site: string): Promise<void> {
    const state = await this.loadState(projectId, userId);
    if (!state) return;
    const next = stateWithoutSite(state, site);
    if (next.cookies.length === state.cookies.length && next.local_storage.length === state.local_storage.length) {
      return;
    }
    await this.saveState(projectId, userId, next);
  }

  /** People with a saved browser in the project. */
  async profileUserIds(projectId: string): Promise<string[]> {
    const result = await this.pool.query<{ user_id: string }>(
      "SELECT user_id::text FROM browser_profiles WHERE project_id = $1 ORDER BY user_id",
      [projectId],
    );
    return result.rows.map((row) => row.user_id);
  }

  async recordVisit(projectId: string, userId: string, url: string, title: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    const redacted = redactUrlSecrets(url);
    if (redacted.length > HISTORY_URL_MAX) return;
    await this.pool.query(
      `WITH visit AS (
         INSERT INTO browser_history (project_id, user_id, url, title)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, user_id, url) DO UPDATE SET title = EXCLUDED.title, visited_at = NOW()
         RETURNING id
       )
       DELETE FROM browser_history
        WHERE id IN (
          SELECT id FROM browser_history
           WHERE project_id = $1 AND user_id = $2 AND id NOT IN (SELECT id FROM visit)
           ORDER BY visited_at DESC, id
           OFFSET $5
        )`,
      [projectId, userId, redacted, title.trim().slice(0, HISTORY_TITLE_MAX), BROWSER_HISTORY_MAX_ROWS - 1],
    );
  }

  async searchHistory(projectId: string, userId: string, query: string, limit: number): Promise<BrowserHistoryEntry[]> {
    const capped = Math.max(
      1,
      Math.min(BROWSER_HISTORY_SEARCH_LIMIT, Math.floor(limit) || BROWSER_HISTORY_SEARCH_LIMIT),
    );
    const text = query.trim().slice(0, 200);
    const pattern = `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const result = await this.pool.query<{ url: string; title: string; visited_at: Date | string }>(
      `SELECT url, title, visited_at
         FROM browser_history
        WHERE user_id = $1 AND project_id = $2
          AND ($3 = '' OR url ILIKE $4 ESCAPE '\\' OR title ILIKE $4 ESCAPE '\\')
        ORDER BY visited_at DESC, id
        LIMIT $5`,
      [userId, projectId, text, pattern, capped],
    );
    return result.rows.map((row) => ({
      url: row.url,
      title: row.title,
      visited_at: new Date(row.visited_at).toISOString(),
    }));
  }

  async clearHistory(projectId: string, userId: string): Promise<void> {
    await this.pool.query("DELETE FROM browser_history WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
  }
}

function parseState(json: string): BrowserState {
  const parsed = JSON.parse(json) as Partial<BrowserState> | null;
  if (
    !parsed ||
    !Array.isArray(parsed.cookies) ||
    !Array.isArray(parsed.local_storage) ||
    !Array.isArray(parsed.tabs)
  ) {
    throw new Error("browser state: unexpected shape");
  }
  return { cookies: parsed.cookies, local_storage: parsed.local_storage, tabs: parsed.tabs };
}
