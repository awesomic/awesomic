import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import { resolveTaskRuntimeAgentToolState } from "@/agent/mcp-bindings.ts";
import { RemoteMcpProbeError } from "@/agent/mcp-remote-probe.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { _resetTeamSecretKeyCacheForTests, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { createMcpRoutes } from "../mcp.ts";
import { createMcpCustomServerRoutes } from "../mcp-custom-servers.ts";

const DB_REACHABLE = await isDbReachable();

function requiredId(result: { rows: Array<{ id: string }> }): string {
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Test fixture insert did not return an id");
  return id;
}

describe.skipIf(!DB_REACHABLE)("custom MCP server database lifecycle", () => {
  test("deleting a custom app cascades its live installation, encrypted secret, and binding", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const nonce = crypto.randomUUID();
      const team = await client.query<{ id: string }>(
        "INSERT INTO teams (name, slug) VALUES ('Custom app delete test', $1) RETURNING id",
        [`custom-app-delete-${nonce}`],
      );
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, 'test-only-password-hash', 'Custom app owner', TRUE) RETURNING id`,
        [`custom-app-delete-${nonce}@example.test`],
      );
      const teamId = requiredId(team);
      const userId = requiredId(user);
      await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [
        userId,
        teamId,
      ]);
      const server = await client.query<{ id: string }>(
        `INSERT INTO mcp_servers
           (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
         VALUES ($1, 'Delete me', 'Database cascade proof', 'custom', 'private',
                 'team_private', $2, $3, 'active') RETURNING id`,
        [`delete-me-${nonce}`, teamId, userId],
      );
      const serverId = requiredId(server);
      const version = await client.query<{ id: string }>(
        `INSERT INTO mcp_server_versions
           (server_id, version_label, protocol_version, transport_kind, endpoint_url,
            content_digest, validation_status)
         VALUES ($1, 'v1', '2025-03-26', 'streamable_http', 'https://delete.example.test/mcp',
                 $2, 'passed') RETURNING id`,
        [serverId, `delete-${nonce}`],
      );
      const versionId = requiredId(version);
      await client.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
      const installation = await client.query<{ id: string }>(
        `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
         VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
        [teamId, serverId, versionId, userId],
      );
      const installationId = requiredId(installation);
      const secret = await client.query<{ id: string }>(
        `INSERT INTO mcp_installation_secrets (installation_id, secret_key, ciphertext, created_by)
         VALUES ($1, 'api_key', 'encrypted-custom-app-secret', $2) RETURNING id`,
        [installationId, userId],
      );
      const secretId = requiredId(secret);
      const binding = await client.query<{ id: string }>(
        `INSERT INTO mcp_bindings
           (team_id, installation_id, server_id, version_id, scope_type, scope_id, created_by)
         VALUES ($1, $2, $3, $4, 'user', $5, $5) RETURNING id`,
        [teamId, installationId, serverId, versionId, userId],
      );
      const bindingId = requiredId(binding);
      // A person signed in to the app with OAuth: the registration and their grant go with it.
      const registrationId = crypto.randomUUID();
      await client.query(
        `INSERT INTO mcp_custom_oauth_clients
           (installation_id, registration_id, issuer, authorization_endpoint, token_endpoint, registration_endpoint,
            revocation_endpoint, resource, client_id, redirect_uri)
         VALUES ($1, $2, 'https://auth.example.test', 'https://auth.example.test/authorize', 'https://auth.example.test/token',
                 'https://auth.example.test/register', 'https://auth.example.test/revoke', 'https://delete.example.test/mcp',
                 'public-client', 'https://app.example.test/api/apps/connections/callback')`,
        [installationId, registrationId],
      );
      const tokenId = requiredId(
        await client.query<{ id: string }>(
          `INSERT INTO mcp_user_oauth_tokens (installation_id, user_id, registration_id, access_ciphertext, refresh_ciphertext)
           VALUES ($1, $2, $3, 'enc:access', 'enc:refresh') RETURNING id`,
          [installationId, userId, registrationId],
        ),
      );
      const revoked: Array<{ id: string; revocation_endpoint: string | null; user_id: string }> = [];

      const routes = createMcpCustomServerRoutes({
        pool: client as unknown as PgPool,
        probeRemote: async () => {
          throw new Error("probe is not used by delete");
        },
        getReadableServer: async () => ({}),
        toServerResponse: (row) => row,
        toInstallationResponse: (row) => row,
        recomputeInstallationStatus: async () => null,
        refreshInstallStats: async () => {},
        revokeOAuthGrants: async (grants) => {
          revoked.push(...grants);
        },
      });
      const ctx: AuthContext = {
        userId,
        email: `custom-app-delete-${nonce}@example.test`,
        name: "Custom app owner",
        userRole: "user",
        sessionToken: `custom-app-delete-${nonce}`,
        teamId,
        teamName: "Custom app delete test",
        teamRole: "member",
      };

      const response = await routes.deleteCustomServer(
        new Request(`http://studio.test/mcp/servers/${serverId}`, { method: "DELETE" }),
        ctx,
      );

      expect(response.status).toBe(204);
      expect((await client.query("SELECT 1 FROM mcp_servers WHERE id = $1", [serverId])).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM mcp_installations WHERE id = $1", [installationId])).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM mcp_installation_secrets WHERE id = $1", [secretId])).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM mcp_bindings WHERE id = $1", [bindingId])).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE id = $1", [tokenId])).rowCount).toBe(0);
      expect(
        (await client.query("SELECT 1 FROM mcp_custom_oauth_clients WHERE installation_id = $1", [installationId]))
          .rowCount,
      ).toBe(0);
      // The grant was read before the delete and handed to the provider-side revoke once.
      expect(revoked.map((grant) => [grant.id, grant.user_id, grant.revocation_endpoint])).toEqual([
        [tokenId, userId, "https://auth.example.test/revoke"],
      ]);
    });
  });
});

type Role = "admin" | "creator" | "originEditor" | "otherEditor";

interface AppFixture {
  teamId: string;
  serverId: string;
  installationId: string;
  versionId: string;
  originProjectId: string;
  otherProjectId: string;
  ctx: Record<Role, AuthContext>;
}

/**
 * One team with an admin, the app's creator, an editor of the origin project
 * and an editor of an unrelated project. The origin binding is written in the
 * same transaction as the server, exactly like registration.
 */
async function seedCustomApp(
  client: PgClient,
  origin: { scopeType: "user" | "project" | "team"; visibility: "private" | "team" },
): Promise<AppFixture> {
  const nonce = crypto.randomUUID();
  const teamId = requiredId(
    await client.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ('Custom app authz', $1) RETURNING id", [
      `custom-app-authz-${nonce}`,
    ]),
  );
  const ids = {} as Record<Role, string>;
  for (const role of ["admin", "creator", "originEditor", "otherEditor"] as const) {
    ids[role] = requiredId(
      await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, 'test-only-password-hash', $2, TRUE) RETURNING id`,
        [`${role}-${nonce}@example.test`, role],
      ),
    );
    await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, $3)", [
      ids[role],
      teamId,
      role === "admin" ? "admin" : "member",
    ]);
  }
  const project = async (owner: string) =>
    requiredId(
      await client.query<{ id: string }>(
        `INSERT INTO projects (team_id, name, slug, visibility, created_by)
         VALUES ($1, 'Authz project', $2, 'private', $3) RETURNING id`,
        [teamId, `authz-${crypto.randomUUID()}`, owner],
      ),
    );
  const originProjectId = await project(ids.originEditor);
  const otherProjectId = await project(ids.otherEditor);
  const serverId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_servers
         (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
       VALUES ($1, 'Authz app', 'Authorization proof', 'custom', $2, 'team_private', $3, $4, 'active') RETURNING id`,
      [`authz-app-${nonce}`, origin.visibility, teamId, ids.creator],
    ),
  );
  const versionId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_server_versions
         (server_id, version_label, protocol_version, transport_kind, endpoint_url, content_digest,
          validation_status, tool_manifest)
       VALUES ($1, 'v1', '2025-03-26', 'streamable_http', $2, $3, 'passed', '[]'::jsonb) RETURNING id`,
      [serverId, `https://authz-${nonce}.example.test/mcp`, `authz-${nonce}`],
    ),
  );
  await client.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
  const installationId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
       VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
      [teamId, serverId, versionId, ids.creator],
    ),
  );
  const originScopeId =
    origin.scopeType === "user" ? ids.creator : origin.scopeType === "project" ? originProjectId : null;
  await client.query(
    `INSERT INTO mcp_bindings (team_id, installation_id, server_id, version_id, scope_type, scope_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [teamId, installationId, serverId, versionId, origin.scopeType, originScopeId, ids.creator],
  );
  const ctxFor = (role: Role): AuthContext => ({
    userId: ids[role],
    email: `${role}-${nonce}@example.test`,
    name: role,
    userRole: "user",
    sessionToken: `${role}-${nonce}`,
    teamId,
    teamName: "Custom app authz",
    teamRole: role === "admin" ? "admin" : "member",
  });
  return {
    teamId,
    serverId,
    installationId,
    versionId,
    originProjectId,
    otherProjectId,
    ctx: {
      admin: ctxFor("admin"),
      creator: ctxFor("creator"),
      originEditor: ctxFor("originEditor"),
      otherEditor: ctxFor("otherEditor"),
    },
  };
}

/** A binding added after registration, as a later transaction would write it. */
async function bindLater(client: PgClient, app: AppFixture, projectId: string, enabled: boolean): Promise<void> {
  await client.query(
    `INSERT INTO mcp_bindings
       (team_id, installation_id, server_id, version_id, scope_type, scope_id, enabled, created_by, created_at)
     VALUES ($1, $2, $3, $4, 'project', $5, $6, $7, now() + interval '1 minute')`,
    [app.teamId, app.installationId, app.serverId, app.versionId, projectId, enabled, app.ctx.admin.userId],
  );
}

/** The routes own their transaction; inside the test transaction BEGIN/COMMIT are no-ops. */
function routesOn(client: PgClient) {
  const pool = {
    query: client.query.bind(client),
    connect: async () => ({
      query: (sql: string, params?: unknown[]) =>
        ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) ? Promise.resolve({ rows: [] }) : client.query(sql, params),
      release: () => undefined,
    }),
  } as unknown as PgPool;
  const custom = createMcpCustomServerRoutes({
    pool,
    probeRemote: async () => ({ toolNames: ["search"], tools: [{ name: "search" }] }),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    getReadableServer: async () => ({}),
    toServerResponse: (row) => row,
    toInstallationResponse: (row) => row,
    recomputeInstallationStatus: async () => null,
    refreshInstallStats: async () => {},
  });
  return { custom, catalog: createMcpRoutes({ pool, probeRemote: async () => ({ toolNames: [] }) }) };
}

const patch = (app: AppFixture) =>
  new Request(`http://studio.test/mcp/servers/${app.serverId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "Renamed" }),
  });
const remove = (app: AppFixture) => new Request(`http://studio.test/mcp/servers/${app.serverId}`, { method: "DELETE" });
const bindTo = (app: AppFixture, projectId: string) =>
  new Request(`http://studio.test/mcp/installations/${app.installationId}/bindings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope_type: "project", scope_id: projectId }),
  });

describe.skipIf(!DB_REACHABLE)("custom app write and bind authority follows its origin", () => {
  test("member cannot bind a team custom app to their own project", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "team", visibility: "team" });
      const { catalog } = routesOn(client);
      await expect(
        catalog.bindInstallation(bindTo(app, app.otherProjectId), app.ctx.otherEditor),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  test("editor of a later-bound project cannot edit or delete the app", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "project", visibility: "team" });
      await bindLater(client, app, app.otherProjectId, true);
      const { custom } = routesOn(client);
      await expect(custom.updateCustomServer(patch(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(custom.deleteCustomServer(remove(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  test("bind-then-PATCH chain is refused", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "team", visibility: "team" });
      const { custom, catalog } = routesOn(client);
      await expect(
        catalog.bindInstallation(bindTo(app, app.otherProjectId), app.ctx.otherEditor),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(custom.updateCustomServer(patch(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(ForbiddenError);
      const bindings = await client.query("SELECT 1 FROM mcp_bindings WHERE installation_id = $1", [
        app.installationId,
      ]);
      expect(bindings.rowCount).toBe(1);
    });
  });

  test("a disabled binding grants nothing", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "project", visibility: "team" });
      await bindLater(client, app, app.otherProjectId, false);
      const { custom } = routesOn(client);
      await expect(custom.deleteCustomServer(remove(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  test("origin-project editor can still edit", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "project", visibility: "team" });
      await bindLater(client, app, app.otherProjectId, true);
      const { custom } = routesOn(client);
      const response = await custom.updateCustomServer(patch(app), app.ctx.originEditor);
      expect(response.status).toBe(200);
      const name = await client.query<{ display_name: string }>("SELECT display_name FROM mcp_servers WHERE id = $1", [
        app.serverId,
      ]);
      expect(name.rows[0]?.display_name).toBe("Renamed");
    });
  });

  test("an app whose origin project is gone is admin-only", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "project", visibility: "team" });
      await bindLater(client, app, app.otherProjectId, true);
      await client.query("DELETE FROM projects WHERE id = $1", [app.originProjectId]);
      const { custom } = routesOn(client);
      await expect(custom.updateCustomServer(patch(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(ForbiddenError);
      expect((await custom.updateCustomServer(patch(app), app.ctx.admin)).status).toBe(200);
    });
  });

  test("creator can edit a Just-me app; teammate gets 404", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "user", visibility: "private" });
      const { custom } = routesOn(client);
      expect((await custom.updateCustomServer(patch(app), app.ctx.creator)).status).toBe(200);
      await expect(custom.updateCustomServer(patch(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(NotFoundError);
      await expect(custom.deleteCustomServer(remove(app), app.ctx.otherEditor)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  test("the installation list hides a teammate's personal app", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "user", visibility: "private" });
      const { catalog } = routesOn(client);
      const listed = async (ctx: AuthContext) => {
        const response = await catalog.listInstallations(new Request("http://studio.test/mcp/installations"), ctx);
        const body = (await response.json()) as { installations: Array<{ id: string }> };
        return body.installations.map((installation) => installation.id);
      };
      expect(await listed(app.ctx.creator)).toContain(app.installationId);
      expect(await listed(app.ctx.otherEditor)).not.toContain(app.installationId);
    });
  });

  test("a successful create or edit probe records the app as healthy now", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "team", visibility: "team" });
      const { custom } = routesOn(client);
      const health = async (installationId: string) =>
        (
          await client.query<{ health_status: string; checked: boolean }>(
            "SELECT health_status, last_checked_at IS NOT NULL AS checked FROM mcp_installations WHERE id = $1",
            [installationId],
          )
        ).rows[0];

      const created = await custom.createCustomServer(
        new Request("http://studio.test/mcp/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            display_name: "Fresh",
            endpoint_url: `https://fresh-${app.serverId}.example.test/mcp`,
          }),
        }),
        app.ctx.admin,
      );
      const body = (await created.json()) as { installation: { id: string } };
      expect(await health(body.installation.id)).toEqual({ health_status: "healthy", checked: true });

      expect((await custom.updateCustomServer(patch(app), app.ctx.admin)).status).toBe(200);
      expect(await health(app.installationId)).toEqual({ health_status: "healthy", checked: true });
    });
  });

  test("changing an endpoint deletes its OAuth registration and user tokens in the edit transaction", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "team", visibility: "team" });
      const registration = await client.query<{ registration_id: string }>(
        `INSERT INTO mcp_custom_oauth_clients (
           installation_id, issuer, authorization_endpoint, token_endpoint,
           registration_endpoint, resource, client_id, redirect_uri
         ) VALUES ($1, 'https://auth.example.test', 'https://auth.example.test/authorize',
                   'https://auth.example.test/token', 'https://auth.example.test/register',
                   'https://api.example.test/mcp', 'client',
                   'https://studio.example.test/api/apps/connections/callback')
         RETURNING registration_id::text`,
        [app.installationId],
      );
      await client.query(
        `INSERT INTO mcp_user_oauth_tokens
           (installation_id, user_id, registration_id, access_ciphertext)
         VALUES ($1, $2, $3, 'test-ciphertext')`,
        [app.installationId, app.ctx.creator.userId, registration.rows[0]?.registration_id],
      );
      const { custom } = routesOn(client);

      const response = await custom.updateCustomServer(
        new Request(`http://studio.test/mcp/servers/${app.serverId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint_url: "https://replacement.example.test/mcp" }),
        }),
        app.ctx.admin,
      );

      expect(response.status).toBe(200);
      expect(
        (await client.query("SELECT 1 FROM mcp_custom_oauth_clients WHERE installation_id = $1", [app.installationId]))
          .rowCount,
      ).toBe(0);
      expect(
        (await client.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE installation_id = $1", [app.installationId]))
          .rowCount,
      ).toBe(0);
    });
  });

  test("Test connection follows the same origin authority as edit", async () => {
    await withTx(await getTestPool(), async (client) => {
      const app = await seedCustomApp(client, { scopeType: "user", visibility: "private" });
      const { catalog } = routesOn(client);
      const test = (ctx: AuthContext) =>
        catalog.testInstallation(
          new Request(`http://studio.test/mcp/installations/${app.installationId}/test`, { method: "POST" }),
          ctx,
        );
      expect((await test(app.ctx.creator)).status).toBe(200);
      await expect(test(app.ctx.otherEditor)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  test("the creator, not a teammate, can rotate a Just-me app's key", async () => {
    const previousKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    try {
      await withTx(await getTestPool(), async (client) => {
        const app = await seedCustomApp(client, { scopeType: "user", visibility: "private" });
        const { catalog } = routesOn(client);
        const rotate = (ctx: AuthContext) =>
          catalog.putSecret(
            new Request(`http://studio.test/mcp/installations/${app.installationId}/secrets/api_key`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ value: "sk-rotated" }),
            }),
            ctx,
          );
        expect((await rotate(app.ctx.creator)).status).toBe(200);
        await expect(rotate(app.ctx.otherEditor)).rejects.toBeInstanceOf(NotFoundError);
      });
    } finally {
      if (previousKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousKey;
    }
  });

  test("a creator removed from the origin project can no longer bind its app", async () => {
    await withTx(await getTestPool(), async (client) => {
      // The creator registered it in a project they no longer edit; the origin
      // project's editor now owns its key, so the creator must not carry the app
      // (and that key) into a project of their own.
      const app = await seedCustomApp(client, { scopeType: "project", visibility: "team" });
      const creatorsProject = requiredId(
        await client.query<{ id: string }>(
          `INSERT INTO projects (team_id, name, slug, visibility, created_by)
           VALUES ($1, 'Creator project', $2, 'private', $3) RETURNING id`,
          [app.teamId, `creator-${crypto.randomUUID()}`, app.ctx.creator.userId],
        ),
      );
      const { catalog } = routesOn(client);
      await expect(catalog.bindInstallation(bindTo(app, creatorsProject), app.ctx.creator)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      // A current editor of the origin project still can.
      await client.query("INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')", [
        creatorsProject,
        app.ctx.originEditor.userId,
      ]);
      expect((await catalog.bindInstallation(bindTo(app, creatorsProject), app.ctx.originEditor)).status).toBe(201);
    });
  });
});

describe.skipIf(!DB_REACHABLE)("custom app registration under concurrency", () => {
  test("two concurrent registrations of the same endpoint create one app and one 409", async () => {
    // The routes own their transactions here, so rows are committed and removed
    // explicitly at the end; this runs only against a throwaway test database.
    const pool = await getTestPool();
    const nonce = crypto.randomUUID();
    const teamId = requiredId(
      await pool.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ('Endpoint race', $1) RETURNING id", [
        `endpoint-race-${nonce}`,
      ]),
    );
    const userId = requiredId(
      await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, 'test-only-password-hash', 'Race admin', TRUE) RETURNING id`,
        [`endpoint-race-${nonce}@example.test`],
      ),
    );
    await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'admin')", [userId, teamId]);
    const ctx: AuthContext = {
      userId,
      email: `endpoint-race-${nonce}@example.test`,
      name: "Race admin",
      userRole: "user",
      sessionToken: `endpoint-race-${nonce}`,
      teamId,
      teamName: "Endpoint race",
      teamRole: "admin",
    };
    // Both registrations pass the early duplicate check before either probe
    // returns, which is exactly the window the transaction lock must close.
    let arrived = 0;
    let release!: () => void;
    const bothProbing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const routes = createMcpCustomServerRoutes({
      pool,
      probeRemote: async () => {
        arrived += 1;
        if (arrived === 2) release();
        await bothProbing;
        return { toolNames: ["search"], tools: [{ name: "search" }] };
      },
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      getReadableServer: async () => ({}),
      toServerResponse: (row) => row,
      toInstallationResponse: (row) => row,
      recomputeInstallationStatus: async () => null,
      refreshInstallStats: async () => {},
    });
    const register = (name: string) =>
      routes.createCustomServer(
        new Request("http://studio.test/mcp/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ display_name: name, endpoint_url: `https://race-${nonce}.example.test/mcp` }),
        }),
        ctx,
      );
    try {
      const results = await Promise.allSettled([register("Race One"), register("Race Two")]);
      const created = results.filter((result) => result.status === "fulfilled");
      const refused = results.filter((result) => result.status === "rejected");
      expect(created).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });
      const servers = await pool.query("SELECT 1 FROM mcp_servers WHERE owner_team_id = $1", [teamId]);
      const installations = await pool.query("SELECT 1 FROM mcp_installations WHERE team_id = $1", [teamId]);
      expect({ servers: servers.rowCount, installations: installations.rowCount }).toEqual({
        servers: 1,
        installations: 1,
      });
    } finally {
      await pool.query("DELETE FROM mcp_installations WHERE team_id = $1", [teamId]);
      await pool.query("UPDATE mcp_servers SET latest_version_id = NULL WHERE owner_team_id = $1", [teamId]);
      await pool.query(
        "DELETE FROM mcp_server_versions WHERE server_id IN (SELECT id FROM mcp_servers WHERE owner_team_id = $1)",
        [teamId],
      );
      await pool.query("DELETE FROM mcp_servers WHERE owner_team_id = $1", [teamId]);
      await pool.query("DELETE FROM memberships WHERE team_id = $1", [teamId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });
});

describe.skipIf(!DB_REACHABLE)("custom OAuth app after a rename", () => {
  test("the renamed app still mounts for its signed-in person with every tool and their own bearer", async () => {
    const previousKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
    _resetTeamSecretKeyCacheForTests();
    try {
      const pool = await getTestPool();
      // The update route opens its own transaction, so the fixture is committed and removed by hand.
      const client = pool;
      let cleanup: (() => Promise<void>) | null = null;
      try {
        const nonce = crypto.randomUUID();
        const teamId = requiredId(
          await client.query<{ id: string }>(
            "INSERT INTO teams (name, slug) VALUES ('OAuth rename', $1) RETURNING id",
            [`oauth-rename-${nonce}`],
          ),
        );
        const userId = requiredId(
          await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, name, email_verified)
             VALUES ($1, 'test-only-password-hash', 'Renamer', TRUE) RETURNING id`,
            [`oauth-rename-${nonce}@example.test`],
          ),
        );
        await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'admin')", [
          userId,
          teamId,
        ]);
        cleanup = async () => {
          await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
          await pool.query("DELETE FROM users WHERE id = $1", [userId]);
        };
        const taskId = requiredId(
          await client.query<{ id: string }>(
            "INSERT INTO tasks (title, team_id, created_by) VALUES ('Chat', $1, $2) RETURNING id",
            [teamId, userId],
          ),
        );
        const serverId = requiredId(
          await client.query<{ id: string }>(
            `INSERT INTO mcp_servers (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
             VALUES ($1, 'Acme Wiki', 'OAuth app', 'custom', 'team', 'team_private', $2, $3, 'active') RETURNING id`,
            [`acme-wiki-${nonce}`, teamId, userId],
          ),
        );
        const endpoint = "https://api.acme-wiki.example.test/v1/mcp";
        const versionId = requiredId(
          await client.query<{ id: string }>(
            `INSERT INTO mcp_server_versions
               (server_id, version_label, protocol_version, transport_kind, endpoint_url, secret_schema, tool_manifest, content_digest, validation_status)
             VALUES ($1, 'v1', '2025-03-26', 'streamable_http', $2,
                     '{"user_oauth_token":{"required":false,"type":"oauth_access_token","header":"Authorization","prefix":"Bearer "}}'::jsonb,
                     '[{"name":"search_books","label":"Search books","capability_class":"search","default_policy":"always_allow"}]'::jsonb,
                     $3, 'passed') RETURNING id`,
            [serverId, endpoint, `acme-wiki-${nonce}`],
          ),
        );
        await client.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
        const installationId = requiredId(
          await client.query<{ id: string }>(
            `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
             VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
            [teamId, serverId, versionId, userId],
          ),
        );
        await client.query(
          `INSERT INTO mcp_bindings (team_id, installation_id, server_id, version_id, scope_type, scope_id, created_by)
           VALUES ($1, $2, $3, $4, 'team', NULL, $5)`,
          [teamId, installationId, serverId, versionId, userId],
        );
        const registrationId = crypto.randomUUID();
        await client.query(
          `INSERT INTO mcp_custom_oauth_clients
             (installation_id, registration_id, issuer, authorization_endpoint, token_endpoint, registration_endpoint, resource, client_id, redirect_uri)
           VALUES ($1, $2, 'https://account.acme-wiki.example.test', 'https://account.acme-wiki.example.test/authorize',
                   'https://account.acme-wiki.example.test/token', 'https://account.acme-wiki.example.test/register',
                   'https://api.acme-wiki.example.test/', 'public-client', 'https://app.example.test/api/apps/connections/callback')`,
          [installationId, registrationId],
        );
        await client.query(
          `INSERT INTO mcp_user_oauth_tokens (installation_id, user_id, registration_id, access_ciphertext, refresh_ciphertext, access_expires_at)
           VALUES ($1, $2, $3, $4, NULL, now() + interval '1 hour')`,
          [installationId, userId, registrationId, encryptTeamSecret("acme-wiki-bearer")],
        );

        const probes: Array<string | undefined> = [];
        const routes = createMcpCustomServerRoutes({
          pool: client as unknown as PgPool,
          probeRemote: async (_endpoint, headers) => {
            probes.push(headers?.Authorization);
            if (!headers?.Authorization) throw new RemoteMcpProbeError("sign_in_required");
            // The renamer's own grant lists one more tool than the first sign-in saw.
            return { toolNames: ["search_books", "read_post"], tools: [] };
          },
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          getReadableServer: async () => ({}),
          toServerResponse: (row) => row,
          toInstallationResponse: (row) => row,
          recomputeInstallationStatus: async () => "configured",
          refreshInstallStats: async () => {},
          prepareOAuth: async () => {
            throw new Error("a kept registration must not re-register");
          },
        });
        const ctx: AuthContext = {
          userId,
          email: `oauth-rename-${nonce}@example.test`,
          name: "Renamer",
          userRole: "user",
          sessionToken: "t",
          teamId,
          teamName: "OAuth rename",
          teamRole: "admin",
        };
        const response = await routes.updateCustomServer(
          new Request(`http://studio.test/mcp/servers/${serverId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ display_name: "Acme Wiki (renamed)" }),
          }),
          ctx,
        );
        expect(response.status).toBe(200);
        expect(probes).toContain("Bearer acme-wiki-bearer");
        expect(
          (await client.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE installation_id = $1", [installationId]))
            .rowCount,
        ).toBe(1);

        const state = await resolveTaskRuntimeAgentToolState(client as unknown as PgPool, taskId, undefined, {
          actingUserId: userId,
          personalAuthorId: userId,
        });
        const descriptor = state.descriptors.find((item) => item.endpointUrl === endpoint);
        expect(descriptor?.toolManifest.map((tool) => tool.name).sort()).toEqual(["read_post", "search_books"]);
        expect(descriptor?.headers).toEqual({ Authorization: "Bearer acme-wiki-bearer" });
      } finally {
        await cleanup?.();
      }
    } finally {
      if (previousKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousKey;
      _resetTeamSecretKeyCacheForTests();
    }
  });
});
