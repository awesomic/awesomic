import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createInviteHandlers } from "../invites.ts";

const INVITE = {
  id: "10000000-0000-4000-8000-000000000001",
  team_id: "10000000-0000-4000-8000-000000000002",
  team_name: "Internal",
  email: "teammate@example.com",
  role: "member",
  status: "pending",
  active: true,
  invited_by: "10000000-0000-4000-8000-000000000003",
};
const TOKEN = "10000000-0000-4000-8000-000000000007";

function registerRequest(): Request {
  return new Request(`http://test/invites/${TOKEN}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: INVITE.email, password: "InvitePass1!", name: "Teammate" }),
  });
}

describe("invite transaction rollback", () => {
  test("malformed tokens fail as invalid links before database access", async () => {
    const pool = {
      query: () => {
        throw new Error("database must not be queried");
      },
      connect: () => {
        throw new Error("database must not be connected");
      },
    } as unknown as PgPool;
    const handlers = createInviteHandlers(pool, "invite-only");

    const validation = await handlers.handleValidateInvite(new Request("http://test/invites/bad/validate"), "bad");
    expect(validation.status).toBe(200);
    expect(await validation.json()).toMatchObject({ valid: false, reason: "invalid" });
    await expect(handlers.handleRegisterInvite(registerRequest(), "bad")).rejects.toThrow("This invitation is invalid");
  });

  test("a membership failure rolls back the new user and leaves the invite unconsumed", async () => {
    const statements: string[] = [];
    let released = false;
    const client = {
      query: async (sql: string) => {
        statements.push(sql.trim());
        if (sql.includes("FROM invitations i")) return { rows: [INVITE], rowCount: 1 };
        if (sql.includes("SELECT 1 FROM users")) return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO users")) {
          return { rows: [{ id: "10000000-0000-4000-8000-000000000004", email: INVITE.email, name: "Teammate" }] };
        }
        if (sql.includes("INSERT INTO memberships")) throw new Error("injected membership failure");
        return { rows: [], rowCount: 0 };
      },
      release: () => {
        released = true;
      },
    };
    const pool = {
      query: async (sql: string) => {
        statements.push(sql.trim());
        if (sql.includes("FROM invitations")) {
          return { rows: [{ email: INVITE.email, status: INVITE.status, active: INVITE.active }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => client,
    } as unknown as PgPool;

    await expect(
      createInviteHandlers(pool, "invite-only").handleRegisterInvite(registerRequest(), TOKEN),
    ).rejects.toThrow("injected membership failure");

    expect(statements.some((sql) => sql === "ROLLBACK")).toBe(true);
    expect(statements.some((sql) => sql.includes("UPDATE invitations"))).toBe(false);
    expect(statements.some((sql) => sql === "COMMIT")).toBe(false);
    expect(released).toBe(true);
  });
});
