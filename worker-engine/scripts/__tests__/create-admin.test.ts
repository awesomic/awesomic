import { describe, expect, test } from "bun:test";
import { SIGNIN_CODE_PREFIX } from "../../src/auth/signin-code.ts";
import type { PgPool } from "../../src/db/pool.ts";
import {
  EXIT_ALREADY_INSTALLED,
  INVITE_ONLY_REFUSAL,
  issueOwnerSigninCode,
  NO_OWNER_FOR_SIGNIN,
  parseCreateAdminArgs,
  runCreateAdmin,
} from "../create-admin.ts";

const OWNER = {
  email: " Owner@Example.test ",
  name: "Owner",
  resetPasswordEmail: "",
  password: "OwnerPass1!",
  signinCode: false,
};

function fakePool(existingUsers: number) {
  const statements: { sql: string; params: unknown[] }[] = [];
  let released = false;
  const query = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql: sql.trim(), params });
    if (sql.includes("SELECT 1 FROM users")) return { rows: Array.from({ length: existingUsers }, () => ({})) };
    if (sql.includes("INSERT INTO users")) return { rows: [{ id: "user-1" }] };
    if (sql.includes("INSERT INTO teams")) return { rows: [{ id: "team-1" }] };
    if (sql.includes("UPDATE users SET password_hash")) return { rows: existingUsers > 0 ? [{ id: "user-1" }] : [] };
    return { rows: [], rowCount: 0 };
  };
  const client = { query, release: () => (released = true) };
  const pool = { connect: async () => client, query } as unknown as PgPool;
  return { pool, statements, wasReleased: () => released };
}

describe("create-admin CLI", () => {
  test("reads every flag it documents", () => {
    expect(parseCreateAdminArgs(["--email", "a@b.test", "--name", "A", "--reset-password", "c@d.test"], "pw")).toEqual({
      email: "a@b.test",
      name: "A",
      resetPasswordEmail: "c@d.test",
      password: "pw",
      signinCode: false,
    });
    expect(parseCreateAdminArgs(["--signin-code"], "").signinCode).toBe(true);
  });

  test("refuses to create the first admin outside invite-only mode, before touching the database", async () => {
    const { pool, statements } = fakePool(0);
    expect(await runCreateAdmin(pool, OWNER, undefined)).toEqual({ code: 1, message: INVITE_ONLY_REFUSAL });
    expect(statements).toHaveLength(0);
  });

  test("exits 3 once any account exists and writes nothing", async () => {
    const { pool, statements, wasReleased } = fakePool(1);
    const result = await runCreateAdmin(pool, OWNER, "invite-only");
    expect(result.code).toBe(EXIT_ALREADY_INSTALLED);
    expect(statements.some((s) => s.sql.includes("INSERT"))).toBe(false);
    expect(statements.map((s) => s.sql)).toContain("ROLLBACK");
    expect(wasReleased()).toBe(true);
  });

  test("creates one verified admin with a personal workspace on an empty database", async () => {
    const { pool, statements } = fakePool(0);
    const result = await runCreateAdmin(pool, OWNER, "invite-only");

    expect(result).toEqual({ code: 0, message: "Created first admin user=user-1 team=team-1" });
    const insertUser = statements.find((s) => s.sql.includes("INSERT INTO users"))!;
    expect(insertUser.sql).toContain("email_verified");
    expect(insertUser.sql).toContain("'admin'");
    expect(insertUser.params[0]).toBe("owner@example.test");
    expect(insertUser.params[1]).not.toBe(OWNER.password);
    expect(statements.find((s) => s.sql.includes("INSERT INTO memberships"))!.sql).toContain("'owner'");
    expect(statements.at(-1)?.sql).toBe("COMMIT");
  });

  test("--reset-password works with INTERNAL_ADMISSION_MODE unset, ends sessions, the claim and the lockout", async () => {
    const { pool, statements } = fakePool(1);
    const args = { ...OWNER, resetPasswordEmail: "Owner@Example.test", password: "NewPass123!" };
    const cleared: string[] = [];
    const result = await runCreateAdmin(pool, args, undefined, async (key) => {
      cleared.push(key);
    });

    expect(result).toEqual({ code: 0, message: "Password reset for owner@example.test" });
    const update = statements.find((s) => s.sql.includes("UPDATE users SET password_hash"))!;
    expect(update.params[0]).toBe("owner@example.test");
    expect(update.params[1]).not.toBe("NewPass123!");
    expect(update.sql).toContain("security_claim_pending_at = NULL");
    expect(statements.some((s) => s.sql.startsWith("DELETE FROM sessions"))).toBe(true);
    expect(cleared).toEqual(["login_fail:owner@example.test"]);
    expect(statements.some((s) => s.sql.includes("INSERT"))).toBe(false);
  });

  test("--reset-password never creates an account for an unknown email", async () => {
    const { pool, statements } = fakePool(0);
    const result = await runCreateAdmin(pool, { ...OWNER, resetPasswordEmail: "nobody@example.test" }, "invite-only");
    expect(result.code).toBe(1);
    expect(result.message).toContain("never creates one");
    expect(statements.some((s) => s.sql.includes("INSERT") || s.sql.startsWith("DELETE"))).toBe(false);
  });

  test("--signin-code issues a code for the first admin and prints only the code line, in any admission mode", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [{ id: "admin-1" }] };
      },
    } as unknown as PgPool;
    expect(await issueOwnerSigninCode(pool, async () => "AB12-CD34-EF56")).toEqual({
      code: 0,
      message: `${SIGNIN_CODE_PREFIX}AB12-CD34-EF56`,
    });
    expect(queries[0]).toContain("role = 'admin'");
    expect(queries.some((sql) => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
  });

  test("--signin-code refuses before any owner exists and writes no code", async () => {
    let issued = false;
    const pool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
    const result = await issueOwnerSigninCode(pool, async () => {
      issued = true;
      return "AB12-CD34-EF56";
    });
    expect(result).toEqual({ code: 1, message: NO_OWNER_FOR_SIGNIN });
    expect(issued).toBe(false);
  });
});
