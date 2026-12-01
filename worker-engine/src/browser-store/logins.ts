/**
 * Rows of `browser_logins` (migration 379): cookies a person imported from a
 * file or saved from a tab, kept for themselves (`user`) or shared with a
 * project. The cookie values are only ever decrypted to be handed to the
 * browser host when a browser starts — never to a response, a log, a turn
 * environment or an agent.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { BrowserCookie, BrowserLoginForStart, BrowserLoginSummary } from "@/browser/service-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import { marketplaceAssignmentGrantSql, teamMembershipSql } from "@/projects/collaboration.ts";
import type { BrowserLoginScope } from "@/shared/browser-contract.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { decryptBrowserLogin, encryptBrowserLogin } from "./crypto.ts";

const log = createLogger("browser-logins");

type Db = Pick<PgPool, "query">;

/** One login row without its value. */
export interface BrowserLoginRow {
  id: string;
  scope_type: BrowserLoginScope;
  scope_id: string;
  owner_user_id: string;
  site: string;
  cookie_count: number;
}

/**
 * Saving a login copied from someone else's shared one is refused (the browser
 * carries their cookies for that site), so only the owner controls who keeps it.
 */
export class BrowserLoginSharedByOtherError extends WorkerError {
  readonly ownerName: string;

  constructor(ownerName: string | null) {
    const name = ownerName?.trim() || "another member";
    super(
      `You're signed in with ${name}'s shared login. Only ${name} can save it.`,
      "browser_login_shared_by_other",
      409,
    );
    this.ownerName = name;
    this.name = "BrowserLoginSharedByOtherError";
  }
}

/** A project shares at most one login per site (`browser_logins_project_site_key`, migration 379). */
export const BROWSER_SITE_ALREADY_SHARED_CODE = "browser_site_already_shared";
const PROJECT_SITE_KEY = "browser_logins_project_site_key";

/**
 * Sharing a site's login with a project where another member already shares
 * one for that site is refused: one shared login per site keeps who is signed
 * in, and who can sign everyone out, unambiguous.
 */
export class BrowserSiteAlreadySharedError extends WorkerError {
  readonly site: string;

  constructor(ownerName: string | null, site: string) {
    const name = ownerName?.trim() || "Another member";
    super(
      `${name} already shares a login for ${site} with this project. Ask them to stop sharing it first, or keep yours for Just me.`,
      BROWSER_SITE_ALREADY_SHARED_CODE,
      409,
    );
    this.site = site;
    this.name = "BrowserSiteAlreadySharedError";
  }
}

function isProjectSiteConflict(error: unknown): boolean {
  const pg = error as { code?: unknown; constraint?: unknown } | null;
  return pg?.code === "23505" && pg.constraint === PROJECT_SITE_KEY;
}

/**
 * A concurrent share of the same site won the unique index: answer as the
 * sequential check does, naming whoever holds it now.
 */
async function siteAlreadySharedError(
  db: Db,
  input: { projectId: string; site: string; userId: string },
): Promise<BrowserSiteAlreadySharedError> {
  const owner = await otherMemberSharedLoginOwner(db, input).catch(() => null);
  return new BrowserSiteAlreadySharedError(owner?.owner_name ?? null, input.site);
}

const SUMMARY_COLUMNS = `l.id::text, l.scope_type, l.scope_id::text, l.owner_user_id::text, l.site, l.cookie_count,
       l.updated_at, u.name AS owner_name`;

interface SummaryRow extends BrowserLoginRow {
  updated_at: Date | string;
  owner_name: string | null;
}

function toSummary(row: SummaryRow, viewerId: string): BrowserLoginSummary {
  return {
    id: row.id,
    site: row.site,
    scope: row.scope_type,
    project_id: row.scope_type === "project" ? row.scope_id : null,
    owner_user_id: row.owner_user_id,
    owner_name: row.owner_name,
    cookie_count: row.cookie_count,
    updated_at: new Date(row.updated_at).toISOString(),
    is_mine: row.owner_user_id === viewerId,
  };
}

/**
 * What a person sees in Keychain → Browser logins: their own logins, and with a
 * project, every login shared with that project (theirs and other members').
 * Project-scope rows of a project that no longer exists are hidden.
 */
export async function listBrowserLogins(
  db: Db,
  input: { userId: string; projectId: string | null },
): Promise<BrowserLoginSummary[]> {
  const result = await db.query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM browser_logins l
       JOIN users u ON u.id = l.owner_user_id
      WHERE (l.owner_user_id = $1 AND (l.scope_type = 'user'
                OR EXISTS (SELECT 1 FROM projects p WHERE p.id = l.scope_id)))
         OR ($2::uuid IS NOT NULL AND l.scope_type = 'project' AND l.scope_id = $2::uuid)
      ORDER BY l.site, l.scope_type, l.updated_at DESC`,
    [input.userId, input.projectId],
  );
  return result.rows.map((row) => toSummary(row, input.userId));
}

/**
 * Logins other members shared with active projects of `teamId`: the candidates
 * for a member's Keychain list. The caller keeps only projects the member can read.
 */
export async function listTeamSharedBrowserLogins(
  db: Db,
  input: { userId: string; teamId: string },
): Promise<BrowserLoginSummary[]> {
  const result = await db.query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM browser_logins l
       JOIN users u ON u.id = l.owner_user_id
       JOIN projects p ON p.id = l.scope_id AND p.team_id = $2 AND p.status = 'active'
      WHERE l.scope_type = 'project' AND l.owner_user_id <> $1
      ORDER BY l.site, l.updated_at DESC`,
    [input.userId, input.teamId],
  );
  return result.rows.map((row) => toSummary(row, input.userId));
}

export async function getBrowserLogin(db: Db, id: string): Promise<BrowserLoginRow | null> {
  const result = await db.query<BrowserLoginRow>(
    `SELECT id::text, scope_type, scope_id::text, owner_user_id::text, site, cookie_count
       FROM browser_logins WHERE id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

export async function getBrowserLoginSummary(
  db: Db,
  id: string,
  viewerId: string,
): Promise<BrowserLoginSummary | null> {
  const result = await db.query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM browser_logins l JOIN users u ON u.id = l.owner_user_id WHERE l.id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row ? toSummary(row, viewerId) : null;
}

/** Another member's login for `site` shared with the project, or null. */
export async function otherMemberSharedLoginOwner(
  db: Db,
  input: { projectId: string; site: string; userId: string },
): Promise<{ owner_user_id: string; owner_name: string | null } | null> {
  const result = await db.query<{ owner_user_id: string; owner_name: string | null }>(
    `SELECT l.owner_user_id::text, u.name AS owner_name
       FROM browser_logins l
       JOIN users u ON u.id = l.owner_user_id
      WHERE l.scope_type = 'project' AND l.scope_id = $1 AND l.site = $2 AND l.owner_user_id <> $3
      ORDER BY l.updated_at DESC
      LIMIT 1`,
    [input.projectId, input.site, input.userId],
  );
  return result.rows[0] ?? null;
}

/**
 * The first of `sites` another member already shares with the project, with
 * that member's name, or null. A pre-check so a multi-site import is refused
 * before anything is written; the write itself checks again (`upsertInTransaction`).
 */
export async function firstSiteSharedByOther(
  db: Db,
  input: { projectId: string; userId: string; sites: readonly string[] },
): Promise<{ site: string; owner_name: string | null } | null> {
  if (input.sites.length === 0) return null;
  const result = await db.query<{ site: string; owner_name: string | null }>(
    `SELECT l.site, u.name AS owner_name
       FROM browser_logins l
       JOIN users u ON u.id = l.owner_user_id
      WHERE l.scope_type = 'project' AND l.scope_id = $1 AND l.site = ANY($2::text[]) AND l.owner_user_id <> $3
      ORDER BY l.site
      LIMIT 1`,
    [input.projectId, [...input.sites], input.userId],
  );
  return result.rows[0] ?? null;
}

/**
 * Saves one site's cookies for an owner and scope, replacing the cookies of an
 * existing row for the same owner, scope and site. Returns the row id. A
 * project-scope save of a site another member already shares there throws
 * `BrowserSiteAlreadySharedError`, also when the two race.
 */
export async function upsertBrowserLogin(
  pool: PgPool,
  input: {
    ownerUserId: string;
    scopeType: BrowserLoginScope;
    scopeId: string;
    site: string;
    cookies: BrowserCookie[];
  },
): Promise<string> {
  if (input.cookies.length === 0) throw new Error("upsertBrowserLogin: no cookies");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const id = await upsertInTransaction(client, input);
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (isProjectSiteConflict(error)) {
      throw await siteAlreadySharedError(pool, {
        projectId: input.scopeId,
        site: input.site,
        userId: input.ownerUserId,
      });
    }
    throw error;
  } finally {
    client.release();
  }
}

async function upsertInTransaction(
  client: PoolClient,
  input: { ownerUserId: string; scopeType: BrowserLoginScope; scopeId: string; site: string; cookies: BrowserCookie[] },
): Promise<string> {
  if (input.scopeType === "project") {
    const sharedBy = await otherMemberSharedLoginOwner(client, {
      projectId: input.scopeId,
      site: input.site,
      userId: input.ownerUserId,
    });
    if (sharedBy) throw new BrowserSiteAlreadySharedError(sharedBy.owner_name, input.site);
  }
  const existing = await client.query<{ id: string }>(
    `SELECT id::text FROM browser_logins
      WHERE scope_type = $1 AND scope_id = $2 AND owner_user_id = $3 AND site = $4
      FOR UPDATE`,
    [input.scopeType, input.scopeId, input.ownerUserId, input.site],
  );
  const id = existing.rows[0]?.id ?? randomUUID();
  const ciphertext = encryptBrowserLogin(
    { id, scopeType: input.scopeType, scopeId: input.scopeId, site: input.site },
    Buffer.from(JSON.stringify(input.cookies), "utf8"),
  );
  if (existing.rows[0]) {
    await client.query(
      `UPDATE browser_logins SET value_ciphertext = $2, cookie_count = $3, updated_at = NOW() WHERE id = $1`,
      [id, ciphertext, input.cookies.length],
    );
  } else {
    await client.query(
      `INSERT INTO browser_logins (id, scope_type, scope_id, owner_user_id, site, cookie_count, value_ciphertext)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, input.scopeType, input.scopeId, input.ownerUserId, input.site, input.cookies.length, ciphertext],
    );
  }
  return id;
}

/**
 * Moves a login to another scope. The ciphertext is bound to the scope, so it is
 * decrypted and sealed again; an existing row of the same owner and site in the
 * target scope takes this row's cookies and this row goes. Returns the id that
 * now holds the login. Sharing a site another member already shares with the
 * target project throws `BrowserSiteAlreadySharedError` and changes nothing.
 */
export async function rescopeBrowserLogin(
  pool: PgPool,
  login: BrowserLoginRow,
  target: { scopeType: BrowserLoginScope; scopeId: string },
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const row = await client.query<{ value_ciphertext: Buffer }>(
      "SELECT value_ciphertext FROM browser_logins WHERE id = $1 FOR UPDATE",
      [login.id],
    );
    const sealed = row.rows[0]?.value_ciphertext;
    if (!sealed) throw new Error("rescopeBrowserLogin: login vanished");
    const cookies = parseCookies(decryptBrowserLogin(identityOf(login), sealed));
    await client.query("DELETE FROM browser_logins WHERE id = $1", [login.id]);
    const id = await upsertInTransaction(client, {
      ownerUserId: login.owner_user_id,
      scopeType: target.scopeType,
      scopeId: target.scopeId,
      site: login.site,
      cookies,
    });
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (isProjectSiteConflict(error)) {
      throw await siteAlreadySharedError(pool, {
        projectId: target.scopeId,
        site: login.site,
        userId: login.owner_user_id,
      });
    }
    throw error;
  } finally {
    client.release();
  }
}

/** One login as the browser injects it, or null when it is gone. */
export async function loadBrowserLoginForStart(db: Db, login: BrowserLoginRow): Promise<BrowserLoginForStart | null> {
  const result = await db.query<{ value_ciphertext: Buffer }>(
    "SELECT value_ciphertext FROM browser_logins WHERE id = $1",
    [login.id],
  );
  const sealed = result.rows[0]?.value_ciphertext;
  if (!sealed) return null;
  return {
    site: login.site,
    cookies: parseCookies(decryptBrowserLogin(identityOf(login), sealed)),
    shared: login.scope_type === "project",
  };
}

export async function deleteBrowserLogin(db: Db, id: string): Promise<boolean> {
  const result = await db.query("DELETE FROM browser_logins WHERE id = $1", [id]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * The most logins one person keeps in one scope (for themselves, or shared with
 * one project). An import past it is refused, so one big cookie file cannot
 * crowd every other login out of the browser's start.
 */
export const BROWSER_LOGINS_PER_SCOPE_MAX = 150;

/**
 * What one browser start carries. The host refuses a start body over 8 MB or
 * with more than 500 logins (`browser-host/wire.ts`); the saved session takes
 * up to 4 MB (`BROWSER_STATE_MAX_BYTES`), so the logins get the rest with room to spare.
 */
export const BROWSER_START_LOGIN_BUDGET = { count: 400, bytes: 3 * 1024 * 1024 } as const;

/** The value bytes the envelope adds around a login's cookie JSON (`crypto.ts`: version, IV, tag). */
const LOGIN_ENVELOPE_BYTES = 1 + 12 + 16;
/** A start login's JSON beyond its cookies: `{"site":…,"cookies":…,"shared":false}`. */
const LOGIN_JSON_OVERHEAD_BYTES = 40;

/** One login row as the start budget sees it. */
export interface StartLoginCandidate {
  id: string;
  shared: boolean;
  /** The login's size in the start body, in bytes. */
  bytes: number;
  updated_at: Date | string;
}

/**
 * The logins a start carries when they don't all fit the budget: other
 * members' shared logins take up to half of it first, then the person's own,
 * then shared ones again with what is left — newest first within each, a login
 * that does not fit is skipped. Returns the ids kept.
 */
export function selectLoginsForStart(
  candidates: readonly StartLoginCandidate[],
  budget: { count: number; bytes: number } = BROWSER_START_LOGIN_BUDGET,
): Set<string> {
  const newestFirst = (a: StartLoginCandidate, b: StartLoginCandidate) =>
    new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime() || a.id.localeCompare(b.id);
  const shared = candidates.filter((login) => login.shared).sort(newestFirst);
  const own = candidates.filter((login) => !login.shared).sort(newestFirst);
  const kept = new Set<string>();
  let count = 0;
  let bytes = 0;
  const take = (logins: readonly StartLoginCandidate[], limit: { count: number; bytes: number }) => {
    for (const login of logins) {
      if (kept.has(login.id) || count >= limit.count) continue;
      if (bytes + login.bytes > limit.bytes) continue;
      kept.add(login.id);
      count += 1;
      bytes += login.bytes;
    }
  };
  take(shared, { count: Math.floor(budget.count / 2), bytes: Math.floor(budget.bytes / 2) });
  take(own, budget);
  take(shared, budget);
  return kept;
}

/**
 * The person reaches the project only through the Marketplace grant (a Human task's
 * primary talent): logins other members share with the project never reach them.
 */
function marketplaceGrantOnlySql(projectIdSql: string, userIdSql: string): string {
  return `(
    NOT ${teamMembershipSql(`(SELECT grant_project.team_id FROM projects grant_project WHERE grant_project.id = ${projectIdSql})`, userIdSql)}
    AND ${marketplaceAssignmentGrantSql(projectIdSql, userIdSql)}
  )`;
}

/** Of `userIds`, the people a login shared with this project may be pushed to. */
export async function sharedLoginRecipients(
  db: Db,
  input: { projectId: string; userIds: readonly string[] },
): Promise<string[]> {
  if (input.userIds.length === 0) return [];
  const result = await db.query<{ user_id: string }>(
    `SELECT recipient.user_id::text AS user_id
       FROM unnest($2::uuid[]) AS recipient(user_id)
      WHERE NOT ${marketplaceGrantOnlySql("$1::uuid", "recipient.user_id")}`,
    [input.projectId, [...input.userIds]],
  );
  return result.rows.map((row) => row.user_id);
}

/**
 * The logins a person's browser starts with: other members' logins shared with
 * the project (`shared: true`), and the person's own — their imports and the
 * logins they themselves shared with this project, which are theirs
 * (`shared: false`). The host applies the person's own first and the shared
 * ones last, on their site only (`startCookies`). Only what fits the host's
 * start limits is loaded (`selectLoginsForStart`); a row that no longer
 * decrypts is skipped. Warnings name only ids and counts.
 */
export async function loadLoginsForStart(
  db: Db,
  input: { projectId: string; userId: string },
): Promise<BrowserLoginForStart[]> {
  const listed = await db.query<BrowserLoginRow & { value_bytes: number; updated_at: Date | string }>(
    `SELECT id::text, scope_type, scope_id::text, owner_user_id::text, site, cookie_count,
            octet_length(value_ciphertext) AS value_bytes, updated_at
       FROM browser_logins
      WHERE (scope_type = 'project' AND scope_id = $1 AND NOT ${marketplaceGrantOnlySql("$1::uuid", "$2::uuid")})
         OR (scope_type = 'user' AND scope_id = $2 AND owner_user_id = $2)`,
    [input.projectId, input.userId],
  );
  const kept = selectLoginsForStart(
    listed.rows.map((row) => ({
      id: row.id,
      shared: row.owner_user_id !== input.userId,
      bytes: Number(row.value_bytes) - LOGIN_ENVELOPE_BYTES + Buffer.byteLength(row.site) + LOGIN_JSON_OVERHEAD_BYTES,
      updated_at: row.updated_at,
    })),
  );
  if (kept.size < listed.rows.length) {
    const skipped = listed.rows.filter((row) => !kept.has(row.id));
    const skippedShared = skipped.filter((row) => row.owner_user_id !== input.userId).length;
    log.warn("browser starts without some logins: they don't fit one start", {
      project_id: input.projectId,
      kept: kept.size,
      skipped_shared: skippedShared,
      skipped_own: skipped.length - skippedShared,
    });
  }
  if (kept.size === 0) return [];
  const result = await db.query<BrowserLoginRow & { value_ciphertext: Buffer }>(
    `SELECT id::text, scope_type, scope_id::text, owner_user_id::text, site, cookie_count, value_ciphertext
       FROM browser_logins
      WHERE id = ANY($1::uuid[])
      ORDER BY CASE WHEN owner_user_id <> $2 THEN 0 ELSE 1 END, updated_at, id`,
    [[...kept], input.userId],
  );
  const out: BrowserLoginForStart[] = [];
  for (const row of result.rows) {
    try {
      out.push({
        site: row.site,
        cookies: parseCookies(decryptBrowserLogin(identityOf(row), row.value_ciphertext)),
        shared: row.owner_user_id !== input.userId,
      });
    } catch (error) {
      log.warn("browser login could not be decrypted; the browser starts without it", {
        login_id: row.id,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return out;
}

/** The sites one owner already keeps in one scope. */
export async function browserLoginSitesInScope(
  db: Db,
  input: { ownerUserId: string; scopeType: BrowserLoginScope; scopeId: string },
): Promise<Set<string>> {
  const result = await db.query<{ site: string }>(
    `SELECT site FROM browser_logins WHERE owner_user_id = $1 AND scope_type = $2 AND scope_id = $3`,
    [input.ownerUserId, input.scopeType, input.scopeId],
  );
  return new Set(result.rows.map((row) => row.site));
}

function identityOf(row: BrowserLoginRow) {
  return { id: row.id, scopeType: row.scope_type, scopeId: row.scope_id, site: row.site };
}

function parseCookies(plain: Buffer): BrowserCookie[] {
  const parsed: unknown = JSON.parse(plain.toString("utf8"));
  if (!Array.isArray(parsed)) throw new Error("browser login: cookie list expected");
  return parsed as BrowserCookie[];
}
