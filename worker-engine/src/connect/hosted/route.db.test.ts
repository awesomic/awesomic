import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { createPersonalKey, revokeGrant } from "../store.ts";
import { createHostedMcpHandler, type HostedMcpServices } from "./route.ts";

const DB_REACHABLE = await isDbReachable();

test.skipIf(!DB_REACHABLE)("hosted MCP rechecks revocation and throttles grant activity writes", async () => {
  const pool = await getTestPool();
  const nonce = randomUUID();
  const previousOrigin = process.env.PUBLIC_APP_URL;
  const origin = "http://127.0.0.1:4568";
  const resource = `${origin}/mcp`;
  process.env.PUBLIC_APP_URL = origin;
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, email_verified)
     VALUES ($1, $2, 'Hosted MCP DB', TRUE) RETURNING id`,
    [`hosted-mcp-${nonce}@example.test`, await hashPassword("test-password")],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("hosted MCP DB fixture did not create a user");
  const key = await createPersonalKey(pool, { userId, label: "Hosted DB", scopes: ["read"], resource });
  const wrongAudienceKey = await createPersonalKey(pool, {
    userId,
    label: "Wrong audience",
    scopes: ["read"],
    resource: `${origin}/different-resource`,
  });
  const services: HostedMcpServices = {
    projects: {
      async listProjects() {
        return { items: [], next_cursor: null, has_more: false };
      },
    },
    files: {
      async listProjectFiles() {
        return { items: [], next_cursor: null, has_more: false };
      },
      async readProjectFile() {
        throw new Error("not used");
      },
    },
    chats: {
      async listChats() {
        return { items: [], next_cursor: null, has_more: false };
      },
      async getChat() {
        throw new Error("not used");
      },
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createHostedMcpHandler(pool, { services }),
  });
  const transport = new StreamableHTTPClientTransport(new URL(`http://${server.hostname}:${server.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key.token}` } },
  });
  const client = new Client({ name: "l6-db-test", version: "1.0.0" });
  try {
    const wrongAudience = await createHostedMcpHandler(pool, { services })(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${wrongAudienceKey.token}` },
      }),
    );
    expect(wrongAudience.status).toBe(401);

    await client.connect(transport);
    const first = await pool.query<{ last_used_at: Date }>("SELECT last_used_at FROM connect_grants WHERE id = $1", [
      key.key.id,
    ]);
    const firstUsedAt = first.rows[0]?.last_used_at;
    expect(firstUsedAt).toBeInstanceOf(Date);

    await client.listTools();
    const second = await pool.query<{ last_used_at: Date }>("SELECT last_used_at FROM connect_grants WHERE id = $1", [
      key.key.id,
    ]);
    expect(second.rows[0]?.last_used_at?.toISOString()).toBe(firstUsedAt?.toISOString());

    expect(await revokeGrant(pool, userId, key.key.id, "personal_key")).toBe(true);
    await expect(client.listTools()).rejects.toThrow();
  } finally {
    await transport.close().catch(() => undefined);
    await server.stop(true);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    if (previousOrigin === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = previousOrigin;
  }
});
