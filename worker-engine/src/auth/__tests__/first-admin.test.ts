import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createFirstAdmin, InstallDoneError, SETUP_LINK_OWNER } from "../first-admin.ts";

const INSTANCE_ID = "0b7c3a52-5d0e-4f0e-9c1a-0d6f8e2b4a11";

function fakePool(existingUsers: number) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql: sql.trim(), params });
    if (sql.includes("SELECT 1 FROM users")) return { rows: Array.from({ length: existingUsers }, () => ({})) };
    if (sql.includes("FROM awesomic_connection")) return { rows: [{ instance_id: INSTANCE_ID, status: "pending" }] };
    if (sql.includes("INSERT INTO users")) return { rows: [{ id: "user-1" }] };
    if (sql.includes("INSERT INTO teams")) return { rows: [{ id: "team-1" }] };
    return { rows: [], rowCount: 0 };
  };
  const pool = { connect: async () => ({ query, release: () => {} }), query } as unknown as PgPool;
  return { pool, statements };
}

describe("createFirstAdmin from the setup link alone", () => {
  test("creates a verified admin named Owner with the instance's placeholder email, no password, welcome skipped", async () => {
    const { pool, statements } = fakePool(0);
    expect(await createFirstAdmin(pool, SETUP_LINK_OWNER)).toEqual({ userId: "user-1", teamId: "team-1" });

    const insert = statements.find((s) => s.sql.includes("INSERT INTO users"))!;
    expect(insert.sql).toContain("email_verified");
    expect(insert.sql).toContain("'admin'");
    const [email, passwordHash, name, onboarding] = insert.params;
    expect(email).toBe(`owner@${INSTANCE_ID}.invalid`);
    expect(passwordHash).toBeNull();
    expect(name).toBe("Owner");
    const welcome = JSON.parse(String(onboarding)).welcome;
    expect(welcome.status).toBe("skipped");
    expect(Number.isNaN(Date.parse(welcome.at))).toBe(false);
    // The instance id is read inside the install transaction, after the empty-table check.
    const order = statements.map((s) => s.sql);
    expect(order.findIndex((sql) => sql.includes("awesomic_connection"))).toBeGreaterThan(
      order.findIndex((sql) => sql.includes("SELECT 1 FROM users")),
    );
    expect(order.at(-1)).toBe("COMMIT");
  });

  test("refuses once any account exists, without touching the instance row", async () => {
    const { pool, statements } = fakePool(1);
    await expect(createFirstAdmin(pool, SETUP_LINK_OWNER)).rejects.toBeInstanceOf(InstallDoneError);
    expect(statements.some((s) => s.sql.includes("awesomic_connection") || s.sql.includes("INSERT"))).toBe(false);
  });

  test("the form's owner keeps an empty onboarding and a hashed password", async () => {
    const { pool, statements } = fakePool(0);
    await createFirstAdmin(pool, { email: "Ada@Example.test", name: "Ada", password: "OwnerPass1!" });
    const insert = statements.find((s) => s.sql.includes("INSERT INTO users"))!;
    expect(insert.params[0]).toBe("ada@example.test");
    expect(insert.params[1]).not.toBe("OwnerPass1!");
    expect(insert.params[3]).toBe("{}");
    expect(statements.some((s) => s.sql.includes("awesomic_connection"))).toBe(false);
  });
});
