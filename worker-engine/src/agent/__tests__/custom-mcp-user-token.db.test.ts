import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { _resetTeamSecretKeyCacheForTests, decryptTeamSecret, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import type { OAuthNetwork } from "../custom-mcp-oauth.ts";
import { resolveCustomMcpUserBearer } from "../custom-mcp-user-token.ts";

/**
 * The refresh path against a real database: the one-statement claim, the
 * compare-and-set on `refresh_claimed_at`, the loser's wait, and the honest
 * outcomes for `invalid_grant` and provider blips. The provider is a fake token
 * endpoint behind the pinned fetch (DNS answered with a fixed public address).
 */

const READY = await isDbReachable();
const TOKEN_ENDPOINT = "https://auth.example.test/token";
const RESOURCE = "https://mcp.example.test/rpc";
const id = (result: { rows: Array<{ id: string }> }) => result.rows[0]!.id;

interface Fixture {
  teamId: string;
  userId: string;
  installationId: string;
  tokenId: string;
}

interface TokenRow {
  access_ciphertext: string;
  refresh_ciphertext: string | null;
  refresh_claimed_at: Date | null;
  access_expires_at: Date | null;
}

/** A fake authorization server reached through the pinned fetch; every call is recorded. */
function fakeTokenEndpoint(respond: (call: number) => Promise<Response> | Response) {
  const calls: Array<{ url: string; host: string | null; form: URLSearchParams }> = [];
  const network: OAuthNetwork = {
    lookup: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), host: headers.get("host"), form: new URLSearchParams(String(init?.body)) });
      return respond(calls.length);
    },
  };
  return { network, calls };
}

/** A provider response that is held until the test releases it, so a re-sign-in can land mid-refresh. */
function heldResponse(respond: () => Response) {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const refreshStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const provider = fakeTokenEndpoint(async () => {
    started();
    await released;
    return respond();
  });
  return { ...provider, release, refreshStarted };
}

const rotatedPair = (access: string, refresh: string, expiresIn = 3600) =>
  Response.json({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: expiresIn });

describe.skipIf(!READY)("custom MCP user-token refresh against the database", () => {
  let previousKey: string | undefined;
  const fixtures: Fixture[] = [];

  beforeAll(() => {
    previousKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
    _resetTeamSecretKeyCacheForTests();
  });

  afterAll(async () => {
    const pool = await getTestPool();
    for (const fixture of fixtures) {
      await pool.query("DELETE FROM teams WHERE id=$1", [fixture.teamId]);
      await pool.query("DELETE FROM users WHERE id=$1", [fixture.userId]);
    }
    if (previousKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
    else process.env.SOMIC_SECRET_ENC_KEY = previousKey;
    _resetTeamSecretKeyCacheForTests();
  });

  /** One signed-in person on one custom app whose access token expired a minute ago. */
  async function seed(
    /** `expiresInSeconds: null` seeds a grant the provider gave no lifetime (`access_expires_at` NULL). */
    options: { expiresInSeconds?: number | null; access?: string; refresh?: string } = {},
  ): Promise<Fixture> {
    const pool = await getTestPool();
    const nonce = crypto.randomUUID();
    const teamId = id(
      await pool.query<{ id: string }>("INSERT INTO teams (name,slug) VALUES ('OAuth refresh',$1) RETURNING id", [
        `oauth-refresh-${nonce}`,
      ]),
    );
    const userId = id(
      await pool.query<{ id: string }>(
        `INSERT INTO users (email,password_hash,name,email_verified) VALUES ($1,'test','OAuth refresh',TRUE) RETURNING id`,
        [`oauth-refresh-${nonce}@example.test`],
      ),
    );
    const fixture: Fixture = { teamId, userId, installationId: "", tokenId: "" };
    fixtures.push(fixture);
    await pool.query("INSERT INTO memberships (user_id,team_id,role) VALUES ($1,$2,'member')", [userId, teamId]);
    const serverId = id(
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_servers (slug,display_name,description,category,visibility,source_kind,owner_team_id,created_by,status)
         VALUES ($1,'Refresh','Refresh','custom','private','team_private',$2,$3,'active') RETURNING id`,
        [`refresh-${nonce}`, teamId, userId],
      ),
    );
    const versionId = id(
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_server_versions (server_id,version_label,protocol_version,transport_kind,endpoint_url,content_digest,validation_status)
         VALUES ($1,'v1','2025-03-26','streamable_http',$2,$3,'passed') RETURNING id`,
        [serverId, RESOURCE, nonce],
      ),
    );
    await pool.query("UPDATE mcp_servers SET latest_version_id=$2 WHERE id=$1", [serverId, versionId]);
    fixture.installationId = id(
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_installations (team_id,server_id,version_id,installed_by,status) VALUES ($1,$2,$3,$4,'configured') RETURNING id`,
        [teamId, serverId, versionId, userId],
      ),
    );
    const registrationId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO mcp_custom_oauth_clients
         (installation_id,registration_id,issuer,authorization_endpoint,token_endpoint,registration_endpoint,resource,client_id,redirect_uri)
       VALUES ($1,$2,'https://auth.example.test','https://auth.example.test/authorize',$3,'https://auth.example.test/register',$4,'public-client',
               'https://app.example.test/api/apps/connections/callback')`,
      [fixture.installationId, registrationId, TOKEN_ENDPOINT, RESOURCE],
    );
    fixture.tokenId = id(
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_user_oauth_tokens (installation_id,user_id,registration_id,access_ciphertext,refresh_ciphertext,access_expires_at)
         VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() + make_interval(secs => $6) END)
         RETURNING id`,
        [
          fixture.installationId,
          userId,
          registrationId,
          encryptTeamSecret(options.access ?? "old-access"),
          encryptTeamSecret(options.refresh ?? "old-refresh"),
          options.expiresInSeconds === null ? null : (options.expiresInSeconds ?? -60),
        ],
      ),
    );
    return fixture;
  }

  async function readRow(tokenId: string): Promise<TokenRow | null> {
    const pool = await getTestPool();
    const result = await pool.query<TokenRow>(
      "SELECT access_ciphertext, refresh_ciphertext, refresh_claimed_at, access_expires_at FROM mcp_user_oauth_tokens WHERE id=$1",
      [tokenId],
    );
    return result.rows[0] ?? null;
  }

  /** The callback's own upsert: a fresh sign-in replaces the pair and clears any claim. */
  async function reSignIn(fixture: Fixture, access: string, refresh: string): Promise<void> {
    const pool = await getTestPool();
    await pool.query(
      `UPDATE mcp_user_oauth_tokens SET access_ciphertext=$2, refresh_ciphertext=$3,
              access_expires_at=now() + interval '1 hour', refresh_claimed_at=NULL, connected_at=now() WHERE id=$1`,
      [fixture.tokenId, encryptTeamSecret(access), encryptTeamSecret(refresh)],
    );
  }

  async function resolve(fixture: Fixture, network: OAuthNetwork) {
    return resolveCustomMcpUserBearer({
      pool: await getTestPool(),
      installationId: fixture.installationId,
      actingUserId: fixture.userId,
      personalAuthorId: fixture.userId,
      endpointUrl: RESOURCE,
      network,
    });
  }

  test("expired token: one UPDATE claim, one refresh, rotated pair written, claim cleared", async () => {
    const fixture = await seed();
    const provider = fakeTokenEndpoint(() => rotatedPair("new-access", "new-refresh"));
    const resolved = await resolve(fixture, provider.network);
    expect(resolved?.accessToken).toBe("new-access");
    expect(resolved?.maskValues).toEqual(["new-access"]);
    expect(provider.calls).toHaveLength(1);
    // The refresh went to the registration's token endpoint, pinned, with the decrypted refresh token.
    expect(provider.calls[0]!.url).toBe("https://93.184.216.34/token");
    expect(provider.calls[0]!.host).toBe("auth.example.test");
    expect(provider.calls[0]!.form.get("grant_type")).toBe("refresh_token");
    expect(provider.calls[0]!.form.get("refresh_token")).toBe("old-refresh");
    expect(provider.calls[0]!.form.get("resource")).toBe(RESOURCE);
    const row = (await readRow(fixture.tokenId))!;
    expect(decryptTeamSecret(row.access_ciphertext)).toBe("new-access");
    expect(decryptTeamSecret(row.refresh_ciphertext!)).toBe("new-refresh");
    expect(row.refresh_claimed_at).toBeNull();
    expect(row.access_expires_at!.getTime()).toBeGreaterThan(Date.now() + 3000_000);
  });

  test("an unexpired token is used as is: no claim, no provider call", async () => {
    const fixture = await seed({ expiresInSeconds: 3600, access: "live-access" });
    const provider = fakeTokenEndpoint(() => rotatedPair("never", "never"));
    const resolved = await resolve(fixture, provider.network);
    expect(resolved?.accessToken).toBe("live-access");
    expect(provider.calls).toHaveLength(0);
    expect((await readRow(fixture.tokenId))!.refresh_claimed_at).toBeNull();
  });

  test("a grant with no expires_in mounts at once: no claim, no provider call, no wait", async () => {
    const fixture = await seed({ expiresInSeconds: null, access: "evergreen-access" });
    const provider = fakeTokenEndpoint(() => rotatedPair("never", "never"));
    const started = Date.now();
    const resolved = await resolve(fixture, provider.network);
    expect(resolved?.accessToken).toBe("evergreen-access");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(provider.calls).toHaveLength(0);
    const row = (await readRow(fixture.tokenId))!;
    expect(row.access_expires_at).toBeNull();
    expect(row.refresh_claimed_at).toBeNull();
  });

  test("a refresh that returns no new refresh token keeps the stored one (RFC 6749 §6)", async () => {
    const fixture = await seed();
    // The SDK re-attaches the old refresh token itself, so the provider response is stubbed below the
    // SDK merge: exactly what a non-rotating provider returns, nothing else.
    const resolved = await resolveCustomMcpUserBearer({
      pool: await getTestPool(),
      installationId: fixture.installationId,
      actingUserId: fixture.userId,
      personalAuthorId: fixture.userId,
      endpointUrl: RESOURCE,
      refresh: async () => ({ access_token: "rotated-access", token_type: "Bearer", expires_in: 3600 }),
    });
    expect(resolved?.accessToken).toBe("rotated-access");
    const row = (await readRow(fixture.tokenId))!;
    expect(decryptTeamSecret(row.access_ciphertext)).toBe("rotated-access");
    expect(decryptTeamSecret(row.refresh_ciphertext!)).toBe("old-refresh");
  });

  test("a refresh answered with expires_in 0 stores an expiry that is already due, so the next turn refreshes again", async () => {
    const fixture = await seed();
    const before = Date.now();
    const resolved = await resolveCustomMcpUserBearer({
      pool: await getTestPool(),
      installationId: fixture.installationId,
      actingUserId: fixture.userId,
      personalAuthorId: fixture.userId,
      endpointUrl: RESOURCE,
      refresh: async () => ({
        access_token: "short-lived",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        expires_in: 0,
      }),
    });
    // The rotated pair is written; its lifetime is zero, not "forever".
    expect(resolved).toBeNull();
    const row = (await readRow(fixture.tokenId))!;
    expect(decryptTeamSecret(row.access_ciphertext)).toBe("short-lived");
    expect(row.access_expires_at).not.toBeNull();
    expect(row.access_expires_at!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(row.access_expires_at!.getTime()).toBeGreaterThanOrEqual(before);
    // The next turn refreshes instead of reusing the dead token.
    const provider = fakeTokenEndpoint(() => rotatedPair("fresh-access", "fresh-refresh"));
    expect((await resolve(fixture, provider.network))?.accessToken).toBe("fresh-access");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.form.get("refresh_token")).toBe("next-refresh");
  });

  test("two concurrent resolves have one refresh winner and the loser waits for the rotated token", async () => {
    const fixture = await seed();
    const provider = fakeTokenEndpoint(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return rotatedPair("shared-access", "shared-refresh");
    });
    const [first, second] = await Promise.all([resolve(fixture, provider.network), resolve(fixture, provider.network)]);
    expect(provider.calls).toHaveLength(1);
    expect(first?.accessToken).toBe("shared-access");
    expect(second?.accessToken).toBe("shared-access");
    expect(decryptTeamSecret((await readRow(fixture.tokenId))!.refresh_ciphertext!)).toBe("shared-refresh");
  });

  test(
    "a turn that cannot take the claim and sees no fresh row proceeds without the server after the wait",
    async () => {
      const fixture = await seed();
      const pool = await getTestPool();
      // Another worker holds a live claim and never finishes.
      await pool.query("UPDATE mcp_user_oauth_tokens SET refresh_claimed_at=now() WHERE id=$1", [fixture.tokenId]);
      const provider = fakeTokenEndpoint(() => rotatedPair("never", "never"));
      const started = Date.now();
      expect(await resolve(fixture, provider.network)).toBeNull();
      expect(Date.now() - started).toBeGreaterThanOrEqual(4900);
      expect(provider.calls).toHaveLength(0);
      expect(decryptTeamSecret((await readRow(fixture.tokenId))!.access_ciphertext)).toBe("old-access");
    },
    { timeout: 15_000 },
  );

  test("a stale claim cannot overwrite a fresh sign-in: the CAS updates zero rows and the fresh grant is used", async () => {
    const fixture = await seed();
    const provider = heldResponse(() => rotatedPair("stale-access", "stale-refresh"));
    const pending = resolve(fixture, provider.network);
    await provider.refreshStarted;
    expect((await readRow(fixture.tokenId))!.refresh_claimed_at).not.toBeNull();
    // The person signs in again while the refresh is in flight.
    await reSignIn(fixture, "fresh-access", "fresh-refresh");
    provider.release();
    const resolved = await pending;
    const row = (await readRow(fixture.tokenId))!;
    expect(decryptTeamSecret(row.access_ciphertext)).toBe("fresh-access");
    expect(decryptTeamSecret(row.refresh_ciphertext!)).toBe("fresh-refresh");
    expect(row.refresh_claimed_at).toBeNull();
    expect(resolved?.accessToken).toBe("fresh-access");
  });

  test("invalid_grant deletes the row for the claim holder", async () => {
    const fixture = await seed();
    const provider = fakeTokenEndpoint(() =>
      Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 }),
    );
    expect(await resolve(fixture, provider.network)).toBeNull();
    expect(provider.calls).toHaveLength(1);
    expect(await readRow(fixture.tokenId)).toBeNull();
  });

  test("invalid_grant from a stale claim holder does not delete a fresh sign-in", async () => {
    const fixture = await seed();
    const provider = heldResponse(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    const pending = resolve(fixture, provider.network);
    await provider.refreshStarted;
    await reSignIn(fixture, "fresh-access", "fresh-refresh");
    provider.release();
    expect(await pending).toBeNull();
    const row = await readRow(fixture.tokenId);
    expect(row).not.toBeNull();
    expect(decryptTeamSecret(row!.access_ciphertext)).toBe("fresh-access");
  });

  test("a refresh 5xx keeps the row, releases the claim, and omits the server for this turn", async () => {
    const fixture = await seed();
    const provider = fakeTokenEndpoint(() => new Response("upstream down", { status: 503 }));
    expect(await resolve(fixture, provider.network)).toBeNull();
    expect(provider.calls).toHaveLength(1);
    const row = (await readRow(fixture.tokenId))!;
    expect(decryptTeamSecret(row.access_ciphertext)).toBe("old-access");
    expect(decryptTeamSecret(row.refresh_ciphertext!)).toBe("old-refresh");
    expect(row.refresh_claimed_at).toBeNull();
    // The next turn may try again at once.
    const retry = fakeTokenEndpoint(() => rotatedPair("retry-access", "retry-refresh"));
    expect((await resolve(fixture, retry.network))?.accessToken).toBe("retry-access");
  });

  test("a wiped registration takes the grant with it: nothing to refresh against", async () => {
    const fixture = await seed();
    const pool = await getTestPool();
    await pool.query("DELETE FROM mcp_custom_oauth_clients WHERE installation_id=$1", [fixture.installationId]);
    const provider = fakeTokenEndpoint(() => rotatedPair("never", "never"));
    expect(await resolve(fixture, provider.network)).toBeNull();
    expect(provider.calls).toHaveLength(0);
    expect(await readRow(fixture.tokenId)).toBeNull();
  });
});
