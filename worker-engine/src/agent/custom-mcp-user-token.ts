import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { PgPool } from "@/db/pool.ts";
import { decryptTeamSecret, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import {
  accessExpiresAt,
  CustomMcpOAuthError,
  type CustomMcpOAuthMetadata,
  customMcpAccessExpiresSoon,
  type OAuthNetwork,
  refreshCustomMcpToken,
} from "./custom-mcp-oauth.ts";

export interface ResolvedCustomMcpBearer {
  accessToken: string;
  maskValues: string[];
}

export interface ResolveCustomMcpUserBearerInput {
  pool: Pick<PgPool, "query">;
  installationId: string;
  actingUserId: string | null | undefined;
  personalAuthorId: string | null | undefined;
  endpointUrl: string;
  /** Test seam for the refresh call; production uses the pinned public fetch. */
  network?: OAuthNetwork;
  /** Test seam for the provider's token response itself (the SDK call), e.g. one without `refresh_token`. */
  refresh?: typeof refreshCustomMcpToken;
}

interface TokenRegistrationRow {
  id: string;
  installation_id: string;
  user_id: string;
  access_ciphertext: string;
  refresh_ciphertext: string | null;
  access_expires_at: Date | string | null;
  refresh_claimed_at: Date | string | null;
  registration_resource: string;
  issuer: string;
  token_endpoint: string;
  client_id: string;
  authorization_endpoint: string;
  registration_endpoint: string | null;
  revocation_endpoint: string | null;
}

/** The refresh outcome decides whether this turn waits for another writer or goes on without the server. */
type RefreshOutcome =
  | { kind: "rotated"; row: TokenRegistrationRow }
  /** The claim was cleared by a re-sign-in mid-refresh: the fresh grant wins. */
  | { kind: "superseded" }
  /** `invalid_grant` or a provider blip: nothing to wait for this turn. */
  | { kind: "unavailable" };

/** How long a turn that lost the refresh claim waits for the winner's rotated pair. */
const CLAIM_WAIT_MS = 5_000;
const CLAIM_POLL_MS = 100;

const ROW_COLUMNS = (alias: string) =>
  `t.id::text, t.installation_id::text, t.user_id::text, t.access_ciphertext, t.refresh_ciphertext,
   t.access_expires_at, t.refresh_claimed_at, ${alias}.resource AS registration_resource, ${alias}.issuer,
   ${alias}.token_endpoint, ${alias}.client_id, ${alias}.authorization_endpoint, ${alias}.registration_endpoint,
   ${alias}.revocation_endpoint`;

/**
 * The SDK maps a `{"error":"invalid_grant"}` token response onto `InvalidGrantError`,
 * whose message is only the provider's free-text description — so the code, not
 * the text, says the grant is gone.
 */
function isInvalidGrant(error: unknown): boolean {
  return error instanceof OAuthError && error.errorCode === "invalid_grant";
}

/**
 * RFC 6749 only recommends `expires_in`: a grant the provider gave no lifetime
 * is usable until the provider says otherwise, never "already expired".
 */
function expiresSoon(row: Pick<TokenRegistrationRow, "access_expires_at">): boolean {
  return customMcpAccessExpiresSoon(row.access_expires_at);
}

function metadataFor(row: TokenRegistrationRow): CustomMcpOAuthMetadata {
  return {
    issuer: row.issuer,
    resource: row.registration_resource,
    authorization_endpoint: row.authorization_endpoint,
    token_endpoint: row.token_endpoint,
    registration_endpoint: row.registration_endpoint ?? row.issuer,
    ...(row.revocation_endpoint ? { revocation_endpoint: row.revocation_endpoint } : {}),
    code_challenge_methods_supported: ["S256"],
  } as CustomMcpOAuthMetadata;
}

async function loadRow(
  pool: Pick<PgPool, "query">,
  where: "installation" | "id",
  params: string[],
): Promise<TokenRegistrationRow | null> {
  const predicate = where === "id" ? "t.id=$1" : "t.installation_id=$1 AND t.user_id=$2";
  const loaded = await pool.query<TokenRegistrationRow>(
    `SELECT ${ROW_COLUMNS("c")}
       FROM mcp_user_oauth_tokens t JOIN mcp_custom_oauth_clients c ON c.registration_id=t.registration_id
      WHERE ${predicate}`,
    params,
  );
  return loaded.rows[0] ?? null;
}

/**
 * One statement takes the refresh claim: it joins the registration (so a wiped
 * registration cannot be refreshed against), re-checks expiry (so a waiter that
 * arrives after the winner wrote the rotated pair claims nothing; a NULL expiry
 * never qualifies), and admits a stale claim only after 30 s (a crashed
 * refresher must not hold it forever).
 */
async function claimRefresh(
  pool: Pick<PgPool, "query">,
  rowId: string,
  mine: Date,
): Promise<TokenRegistrationRow | null> {
  const claim = await pool.query<TokenRegistrationRow>(
    `UPDATE mcp_user_oauth_tokens t SET refresh_claimed_at=$2
       FROM mcp_custom_oauth_clients r
      WHERE t.id=$1 AND r.installation_id = t.installation_id AND r.registration_id = t.registration_id
        AND t.access_expires_at IS NOT NULL AND t.access_expires_at < now() + interval '60 seconds'
        AND (t.refresh_claimed_at IS NULL OR t.refresh_claimed_at < now() - interval '30 seconds')
      RETURNING ${ROW_COLUMNS("r")}`,
    [rowId, mine],
  );
  return claim.rows[0] ?? null;
}

/**
 * Refresh outside any transaction, then compare-and-set on the claim: a
 * re-sign-in upsert clears `refresh_claimed_at`, so a stale refresher can
 * neither overwrite nor delete the fresh grant. A provider that does not rotate
 * refresh tokens (RFC 6749 §6) leaves the stored one in place.
 */
async function refreshClaimed(
  input: ResolveCustomMcpUserBearerInput,
  row: TokenRegistrationRow,
  mine: Date,
): Promise<RefreshOutcome> {
  const guard = `WHERE id=$1 AND refresh_claimed_at=$2`;
  try {
    if (!row.refresh_ciphertext) throw new CustomMcpOAuthError("missing refresh token");
    const refreshed = (await (input.refresh ?? refreshCustomMcpToken)(
      metadataFor(row),
      row.client_id,
      decryptTeamSecret(row.refresh_ciphertext),
      input.network,
    )) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!refreshed.access_token) throw new CustomMcpOAuthError("refresh returned no access token");
    const accessCiphertext = encryptTeamSecret(refreshed.access_token);
    const refreshCiphertext = refreshed.refresh_token
      ? encryptTeamSecret(refreshed.refresh_token)
      : row.refresh_ciphertext;
    const expiresAt = accessExpiresAt(refreshed.expires_in);
    const updated = await input.pool.query(
      `UPDATE mcp_user_oauth_tokens SET access_ciphertext=$3, refresh_ciphertext=$4, access_expires_at=$5, refresh_claimed_at=NULL ${guard}`,
      [row.id, mine, accessCiphertext, refreshCiphertext, expiresAt],
    );
    if (updated.rowCount === 0) return { kind: "superseded" };
    return {
      kind: "rotated",
      row: {
        ...row,
        access_ciphertext: accessCiphertext,
        refresh_ciphertext: refreshCiphertext,
        access_expires_at: expiresAt,
        refresh_claimed_at: null,
      },
    };
  } catch (error) {
    if (isInvalidGrant(error)) {
      // The grant is gone at the provider: the row goes too, and the app reads "Sign in" again.
      await input.pool.query(`DELETE FROM mcp_user_oauth_tokens ${guard}`, [row.id, mine]);
    } else {
      // A provider blip keeps the grant; the claim is released so the next turn retries.
      console.warn("custom MCP token refresh failed; server skipped this turn", {
        installation_id: input.installationId,
        reason: error instanceof Error ? error.name : "unknown",
      });
      await input.pool.query(`UPDATE mcp_user_oauth_tokens SET refresh_claimed_at=NULL ${guard}`, [row.id, mine]);
    }
    return { kind: "unavailable" };
  }
}

/** Poll for another refresher's rotated pair (or a fresh sign-in) until the wait budget runs out. */
async function awaitFreshRow(pool: Pick<PgPool, "query">, rowId: string): Promise<TokenRegistrationRow | null> {
  const deadline = Date.now() + CLAIM_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
    const candidate = await loadRow(pool, "id", [rowId]);
    if (!candidate) return null;
    if (!expiresSoon(candidate) && !candidate.refresh_claimed_at) return candidate;
  }
  return null;
}

/**
 * Resolve the acting person's bearer for one custom app, refreshing once at turn
 * start when needed. A grant is usable only by its author and only for the
 * registered resource; anything else means the server is not mounted this turn.
 */
export async function resolveCustomMcpUserBearer(
  input: ResolveCustomMcpUserBearerInput,
): Promise<ResolvedCustomMcpBearer | null> {
  if (!input.actingUserId || input.actingUserId !== input.personalAuthorId) return null;
  let row = await loadRow(input.pool, "installation", [input.installationId, input.actingUserId]);
  if (!row) return null;
  if (!checkResourceAllowed({ requestedResource: input.endpointUrl, configuredResource: row.registration_resource })) {
    console.warn("custom MCP OAuth resource mismatch; server not mounted", { installation_id: input.installationId });
    return null;
  }
  if (expiresSoon(row)) {
    if (!row.refresh_ciphertext) return null;
    const rowId = row.id;
    const mine = new Date();
    const claimed = await claimRefresh(input.pool, rowId, mine);
    // The claim winner refreshes; a loser — or a winner whose claim a re-sign-in
    // cleared mid-refresh — waits for the fresh row the other writer leaves.
    const outcome: RefreshOutcome = claimed ? await refreshClaimed(input, claimed, mine) : { kind: "superseded" };
    if (outcome.kind === "unavailable") return null;
    row = outcome.kind === "rotated" ? outcome.row : await awaitFreshRow(input.pool, rowId);
    if (!row || expiresSoon(row)) return null;
  }
  try {
    const token = decryptTeamSecret(row.access_ciphertext);
    return { accessToken: token, maskValues: [token] };
  } catch (error) {
    // Our stored copy no longer decrypts: the app is left out of this turn, so say why.
    console.warn("custom MCP sign-in token could not be decrypted; server not mounted", {
      installation_id: input.installationId,
      error: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
}
