import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { authenticateConnectBearer } from "@/connect/bearer.ts";
import { canonicalResource, createOAuthRoutes } from "@/connect/oauth/routes.ts";
import type { PgPool } from "@/db/pool.ts";
import { createConnectGrantRoutes } from "./connect-grants.ts";
import { createConnectKeyRoutes, parsePersonalKeyInput } from "./connect-keys.ts";

const USER: AuthContext = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "person@example.test",
  name: "Person",
  userRole: "user",
  sessionToken: "session",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function routePool(impersonatedByUserId: string | null = null) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const grant = {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "personal_key",
    label: "Laptop",
    scopes: ["read"],
    resource: "https://studio.example/mcp",
    created_at: "2026-10-07T00:00:00.000Z",
    last_used_at: null,
    revoked_at: null,
  };
  const client = {
    async query<T>(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("INSERT INTO connect_grants")) return { rows: [grant as T], rowCount: 1 };
      if (sql.includes("UPDATE connect_grants"))
        return {
          rows: values[0] === grant.id ? ([{ id: grant.id }] as T[]) : [],
          rowCount: values[0] === grant.id ? 1 : 0,
        };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    async query<T>(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("FROM sessions")) {
        return values[0] === USER.sessionToken
          ? {
              rows: [
                {
                  user_id: USER.userId,
                  email: USER.email,
                  name: USER.name,
                  avatar_url: null,
                  user_role: USER.userRole,
                  team_id: null,
                  team_name: null,
                  team_role: null,
                  impersonated_by_user_id: impersonatedByUserId,
                  refresh_eligible: false,
                } as T,
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("AS redirect_host"))
        return {
          rows: [{ ...grant, kind: "oauth", redirect_host: "anysphere.cursor-mcp" } as T],
          rowCount: 1,
        };
      if (sql.includes("FROM connect_grants g")) return { rows: [{ ...grant, last4: "Ab_9" } as T], rowCount: 1 };
      if (sql.includes("FROM connect_grants")) return { rows: [{ ...grant, kind: "oauth" } as T], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PgPool;
  return { pool, queries, grant };
}

describe("signed-in connect management routes", () => {
  test("parses only the strict snake_case key contract", () => {
    expect(parsePersonalKeyInput({ label: " CI ", scopes: ["chat", "read", "chat"] })).toEqual({
      label: "CI",
      scopes: ["read", "chat"],
    });
    expect(() => parsePersonalKeyInput({ label: "CI", scopes: ["read"], clientLabel: "no" })).toThrow(
      "unsupported fields",
    );
    expect(() => parsePersonalKeyInput({ label: "CI", scopes: ["chat"] })).toThrow("read or read and chat");
  });

  test("reveals a generated key only in the create response and stores only its hash", async () => {
    const { pool, queries } = routePool();
    const routes = createConnectKeyRoutes(pool, () => "https://studio.example/mcp");
    const created = await routes.create(
      new Request("https://studio.example/connect/keys", {
        method: "POST",
        headers: { Authorization: `Bearer ${USER.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Laptop", scopes: ["read"] }),
      }),
    );
    const body = (await created.json()) as { token: string; key: Record<string, unknown> };
    expect(created.status).toBe(201);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    expect(body.token).toStartWith("awsk_");
    expect(body.key).not.toHaveProperty("token_hash");
    const tokenInsert = queries.find(({ sql }) => sql.includes("INSERT INTO connect_tokens"));
    expect(tokenInsert?.values[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenInsert?.values).not.toContain(body.token);

    const listed = await routes.list(
      new Request("https://studio.example/connect/keys", {
        headers: { Authorization: `Bearer ${USER.sessionToken}` },
      }),
    );
    expect(JSON.stringify(await listed.json())).not.toContain(body.token);
  });

  test("binds personal keys, protected-resource metadata, and bearer verification to one public resource", async () => {
    const originalPublicAppUrl = process.env.PUBLIC_APP_URL;
    process.env.PUBLIC_APP_URL = "https://studio.example";
    let storedResource: string | undefined;
    let verifierResource: string | undefined;
    const grant = {
      id: "22222222-2222-4222-8222-222222222222",
      kind: "personal_key" as const,
      label: "Laptop",
      scopes: ["read"],
      resource: "",
      created_at: "2026-10-07T00:00:00.000Z",
      last_used_at: null,
      revoked_at: null,
    };
    const client = {
      async query<T>(sql: string, values: unknown[] = []) {
        if (sql.includes("INSERT INTO connect_grants")) {
          storedResource = String(values[3]);
          return { rows: [{ ...grant, resource: storedResource } as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 1 };
      },
      release() {},
    };
    const pool = {
      connect: async () => client,
      async query<T>(sql: string, values: unknown[] = []) {
        if (sql.includes("FROM sessions")) {
          return {
            rows: [
              {
                user_id: USER.userId,
                email: USER.email,
                name: USER.name,
                avatar_url: null,
                user_role: USER.userRole,
                team_id: null,
                team_name: null,
                team_role: null,
                impersonated_by_user_id: null,
                refresh_eligible: false,
              } as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM connect_tokens t JOIN connect_grants g")) {
          verifierResource = String(values[1]);
          return { rows: [] as T[], rowCount: 0 };
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    } as unknown as PgPool;

    try {
      const keys = createConnectKeyRoutes(pool, canonicalResource);
      const created = await keys.create(
        new Request("https://studio.example/connect/keys", {
          method: "POST",
          headers: { Authorization: `Bearer ${USER.sessionToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ label: "Laptop", scopes: ["read"] }),
        }),
      );
      const token = ((await created.json()) as { token: string }).token;
      const oauth = createOAuthRoutes({ pool, redis: {} as Redis });
      const prm = (await oauth
        .prm(new Request("https://studio.example/.well-known/oauth-protected-resource"))
        .json()) as {
        resource: string;
      };
      await expect(
        authenticateConnectBearer(
          pool,
          new Request("https://studio.example/mcp", { headers: { Authorization: `Bearer ${token}` } }),
          prm.resource,
        ),
      ).rejects.toThrow("Invalid or revoked connect token");

      expect(storedResource).toBe("https://studio.example/mcp");
      expect(storedResource).toBe(prm.resource);
      expect(verifierResource).toBe(prm.resource);
    } finally {
      if (originalPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = originalPublicAppUrl;
    }
  });

  test("scopes list and revoke queries to the signed-in owner and grant kind", async () => {
    const { pool, queries, grant } = routePool();
    const keys = createConnectKeyRoutes(pool, () => "https://studio.example/mcp");
    const grants = createConnectGrantRoutes(pool);
    await keys.revoke(
      new Request(`https://studio.example/connect/keys/${grant.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${USER.sessionToken}` },
      }),
    );
    const listedGrants = await grants.list(
      new Request("https://studio.example/connect/grants", {
        headers: { Authorization: `Bearer ${USER.sessionToken}` },
      }),
    );
    expect(await listedGrants.json()).toMatchObject({
      grants: [{ label: "Laptop", redirect_host: "anysphere.cursor-mcp" }],
    });
    expect(
      queries.some(
        ({ sql, values }) => sql.includes("user_id = $2") && values[1] === USER.userId && values[2] === "personal_key",
      ),
    ).toBe(true);
    expect(
      queries.some(
        ({ sql, values }) => sql.includes("revoked_at IS NULL") && values[0] === USER.userId && values[1] === "oauth",
      ),
    ).toBe(true);
  });

  test("returns not found for another user's or already absent key", async () => {
    const { pool } = routePool();
    const routes = createConnectKeyRoutes(pool, () => "https://studio.example/mcp");
    const response = await routes.revoke(
      new Request("https://studio.example/connect/keys/33333333-3333-4333-8333-333333333333", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${USER.sessionToken}` },
      }),
    );
    expect(response.status).toBe(404);
  });

  test("refuses key creation and key or grant revocation while impersonating", async () => {
    const { pool, queries, grant } = routePool("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const keys = createConnectKeyRoutes(pool, () => "https://studio.example/mcp");
    const grants = createConnectGrantRoutes(pool);
    const auth = { Authorization: `Bearer ${USER.sessionToken}` };

    const create = await keys.create(
      new Request("https://studio.example/connect/keys", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Blocked", scopes: ["read"] }),
      }),
    );
    const revokeKey = await keys.revoke(
      new Request(`https://studio.example/connect/keys/${grant.id}`, { method: "DELETE", headers: auth }),
    );
    const revokeGrant = await grants.revoke(
      new Request(`https://studio.example/connect/grants/${grant.id}`, { method: "DELETE", headers: auth }),
    );

    expect([create.status, revokeKey.status, revokeGrant.status]).toEqual([403, 403, 403]);
    for (const response of [create, revokeKey, revokeGrant]) {
      expect((await response.json()).message).toBe("These actions are unavailable while impersonating a user");
    }
    expect(
      queries.some(({ sql }) => sql.includes("INSERT INTO connect_grants") || sql.includes("UPDATE connect_grants")),
    ).toBe(false);
  });
});
