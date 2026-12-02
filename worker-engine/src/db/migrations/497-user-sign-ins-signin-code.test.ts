import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { SIGN_IN_METHODS } from "@/auth/sign-in-record.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const methodsIn = (sql: string): string[] =>
  [...(/CHECK \(method IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1] as string);

const DB_REACHABLE = await isDbReachable();
const up = readFileSync(new URL("./497-user-sign-ins-signin-code.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./497-user-sign-ins-signin-code.down.sql", import.meta.url), "utf8");

describe("497 user_sign_ins signin_code method", () => {
  test("admits exactly the sign-in methods the worker records", () => {
    expect(methodsIn(up).sort()).toEqual([...SIGN_IN_METHODS].sort());
  });

  test("down removes signin_code rows before restoring the narrower list", () => {
    expect(down.indexOf("DELETE FROM user_sign_ins WHERE method = 'signin_code'")).toBeLessThan(
      down.indexOf("ADD CONSTRAINT"),
    );
    expect(methodsIn(down)).not.toContain("signin_code");
    expect(methodsIn(down)).toHaveLength(SIGN_IN_METHODS.length - 1);
  });

  test.skipIf(!DB_REACHABLE)("applies, accepts signin_code, and rolls back cleanly", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `sign_ins_497_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(
        "CREATE TABLE user_sign_ins (method TEXT NOT NULL CONSTRAINT user_sign_ins_method_check CHECK (method IN ('password')))",
      );
      await client.query(up);
      await client.query("INSERT INTO user_sign_ins (method) VALUES ('signin_code')");
      await client.query(down);
      expect((await client.query("SELECT 1 FROM user_sign_ins")).rowCount).toBe(0);
      await client.query("SAVEPOINT rejected");
      await expect(client.query("INSERT INTO user_sign_ins (method) VALUES ('signin_code')")).rejects.toThrow(
        /user_sign_ins_method_check/,
      );
      await client.query("ROLLBACK TO SAVEPOINT rejected");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
