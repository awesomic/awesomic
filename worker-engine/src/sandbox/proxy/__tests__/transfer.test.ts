import { describe, expect, test } from "bun:test";
import { issueTransferTurnCapability } from "@/projects/transfer-turn-capability.ts";
import { handleTransferProxy } from "../transfer.ts";

const SECRET = "transfer-capability-test-secret-0000001";
const ACTION = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "33333333-3333-4333-8333-333333333333";
const USER = "44444444-4444-4444-8444-444444444444";

function request(token: string, input: Record<string, unknown>) {
  return new Request("https://studio.example/proxy/transfer", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "create_project", input }),
  });
}

function token() {
  return issueTransferTurnCapability(
    { actionId: ACTION, sessionId: SESSION, messageId: MESSAGE, userId: USER },
    SECRET,
  );
}

describe("transfer broker", () => {
  test("rejects invalid capabilities before database access", async () => {
    let queried = false;
    const response = await handleTransferProxy(request("transfer_v1.invalid", { name: "One", source_key: "one" }), {
      pool: {
        query: async () => {
          queried = true;
          return { rows: [] };
        },
      } as never,
      transferCapabilitySecret: SECRET,
    });
    expect(response.status).toBe(401);
    expect(queried).toBe(false);
  });

  test("rejects model-provided identity or authority fields", async () => {
    const response = await handleTransferProxy(
      request(token(), {
        name: "One",
        source_key: "one",
        user_id: USER,
      }),
      {
        pool: { query: async () => ({ rows: [] }) } as never,
        transferCapabilitySecret: SECRET,
      },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_input" });
  });

  test("rejects a valid token when the bound action is not authorized at execution time", async () => {
    let sql = "";
    let params: unknown[] = [];
    const response = await handleTransferProxy(request(token(), { name: "One", source_key: "one" }), {
      pool: {
        async query(nextSql: string, nextParams: unknown[]) {
          sql = nextSql;
          params = nextParams;
          return { rows: [] };
        },
      } as never,
      transferCapabilitySecret: SECRET,
    });
    expect(response.status).toBe(403);
    expect(sql).toContain("a.projects_authorized = TRUE");
    expect(sql).toContain("a.session_id = s.id");
    expect(sql).toContain("a.task_id = t.id");
    expect(sql).toContain("t.project_id IS NULL");
    expect(sql).toContain("s.status = 'running'");
    expect(sql).toContain("FROM agent_messages newer");
    expect(sql).toContain("newer.seq > msg.seq");
    expect(sql).toContain("msg.content->'author'->>'id' = a.user_id::text");
    expect(params).toEqual([SESSION, MESSAGE, ACTION]);
  });

  test("maps known validation errors to stable public codes", async () => {
    const response = await handleTransferProxy(request(token(), { name: "", source_key: "one" }), {
      pool: {
        query: async () => ({
          rows: [
            { id: ACTION, user_id: USER, team_id: "55555555-5555-4555-8555-555555555555", source_message_key: MESSAGE },
          ],
        }),
      } as never,
      transferCapabilitySecret: SECRET,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "transfer_project_name_invalid" });
  });

  test("does not expose PostgreSQL or internal errors", async () => {
    const response = await handleTransferProxy(request(token(), { name: "One", source_key: "one" }), {
      pool: {
        query: async () => ({
          rows: [
            { id: ACTION, user_id: USER, team_id: "55555555-5555-4555-8555-555555555555", source_message_key: MESSAGE },
          ],
        }),
        connect: async () => {
          throw new Error('relation "projects" does not exist');
        },
      } as never,
      transferCapabilitySecret: SECRET,
    });
    const payload = await response.json();
    expect(response.status).toBe(400);
    expect(payload).toEqual({ error: "transfer_failed" });
    expect(JSON.stringify(payload)).not.toContain("relation projects does not exist");
  });

  test("maps the service-owned project capacity error", async () => {
    const client = {
      async query(sql: string) {
        if (["BEGIN", "ROLLBACK", "COMMIT"].includes(sql)) return { rows: [] };
        if (sql.includes("FROM memory_transfer_actions a")) {
          return {
            rows: [
              {
                id: ACTION,
                user_id: USER,
                team_id: "55555555-5555-4555-8555-555555555555",
                source_message_key: MESSAGE,
              },
            ],
          };
        }
        if (sql.includes("FROM project_creation_provenance provenance")) return { rows: [] };
        if (sql.includes("COUNT(*)::text AS count")) return { rows: [{ count: "10" }] };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const response = await handleTransferProxy(request(token(), { name: "One", source_key: "one" }), {
      pool: {
        query: async () => ({
          rows: [
            { id: ACTION, user_id: USER, team_id: "55555555-5555-4555-8555-555555555555", source_message_key: MESSAGE },
          ],
        }),
        connect: async () => client,
      } as never,
      transferCapabilitySecret: SECRET,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "transfer_project_limit_exceeded" });
  });
});
