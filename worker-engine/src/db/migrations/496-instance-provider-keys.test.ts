import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { SERVER_KEY_PROVIDERS } from "@/shared/server-provider-keys.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = readFileSync(new URL("./496-instance-provider-keys.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./496-instance-provider-keys.down.sql", import.meta.url), "utf8");
const DB_REACHABLE = await isDbReachable();

const providersIn = (sql: string): string[] =>
  [...(/CHECK \(provider IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1] as string);

describe("496 instance provider keys migration", () => {
  test("admits exactly the providers the key accessor knows", () => {
    expect(providersIn(up).sort()).toEqual([...SERVER_KEY_PROVIDERS].sort());
  });

  test("is expand-only: one new table, nothing altered or dropped; down drops only that table", () => {
    const statements = up
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(statements).toContain("CREATE TABLE IF NOT EXISTS instance_provider_keys");
    expect(statements).not.toMatch(/^\s*(ALTER|DROP|DELETE|UPDATE|INSERT|TRUNCATE)\b/im);
    expect(down.trim()).toBe("DROP TABLE IF EXISTS instance_provider_keys;");
  });

  test.skipIf(!DB_REACHABLE)("applies twice, keeps one row per provider and survives deleting the admin", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `provider_keys_496_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
      await client.query(up);
      await client.query(up);
      const admin = randomUUID();
      await client.query("INSERT INTO users (id) VALUES ($1)", [admin]);
      await client.query(
        "INSERT INTO instance_provider_keys (provider, ciphertext, masked_tail, updated_by) VALUES ('openai', 'v1:a:b', 'abcd', $1)",
        [admin],
      );
      await client.query("SAVEPOINT duplicate");
      await expect(
        client.query(
          "INSERT INTO instance_provider_keys (provider, ciphertext, masked_tail) VALUES ('openai', 'x', 'y')",
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT duplicate");
      await client.query("SAVEPOINT unknown");
      await expect(
        client.query(
          "INSERT INTO instance_provider_keys (provider, ciphertext, masked_tail) VALUES ('mistral', 'x', 'y')",
        ),
      ).rejects.toThrow(/instance_provider_keys_provider_check/);
      await client.query("ROLLBACK TO SAVEPOINT unknown");
      await client.query("DELETE FROM users WHERE id = $1", [admin]);
      const rows = await client.query(
        "SELECT provider, updated_by, updated_at IS NOT NULL AS stamped FROM instance_provider_keys",
      );
      expect(rows.rows).toEqual([{ provider: "openai", updated_by: null, stamped: true }]);
      await client.query(down);
      expect((await client.query("SELECT to_regclass('instance_provider_keys') AS t")).rows[0]).toEqual({ t: null });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
