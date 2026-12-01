import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/273-oauth-identities.sql").text();
const down = await Bun.file("src/db/migrations/273-oauth-identities.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("273 oauth identities migration", () => {
  test("makes password_hash nullable for OAuth-only accounts", () => {
    expect(up).toContain("ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL");
    // Manual down is best-effort and documents that it fails on OAuth-only rows.
    expect(down).toContain("ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL");
  });

  test("creates the oauth identity contract-lock table and its rollback", () => {
    expect(up).toContain("CREATE TABLE IF NOT EXISTS user_oauth_identities");
    expect(up).toContain("user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE");
    expect(up).toContain("UNIQUE (provider, provider_user_id)");
    expect(up).toContain("CREATE INDEX user_oauth_identities_user_id_idx ON user_oauth_identities(user_id)");
    expect(down).toContain("DROP TABLE IF EXISTS user_oauth_identities");
  });

  test("rollback is atomic and refuses before the destructive drop when OAuth-only users exist", () => {
    // A manual rollback while NULL-hash (OAuth-only) users exist must change
    // nothing: it cannot restore NOT NULL, and dropping user_oauth_identities
    // first would irreversibly delete provider links and then fail. So the
    // precondition guard must run BEFORE the DROP, and the whole script must be
    // one transaction so any failure leaves the database untouched. Lock that
    // shape so a future edit can't reintroduce the destroy-then-fail ordering.
    expect(down).toContain("BEGIN;");
    expect(down).toContain("COMMIT;");
    expect(down).toContain("RAISE EXCEPTION");

    const guardIdx = down.indexOf("password_hash IS NULL");
    const dropIdx = down.indexOf("DROP TABLE IF EXISTS user_oauth_identities");
    const setNotNullIdx = down.indexOf("ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(dropIdx).toBeGreaterThan(-1);
    expect(setNotNullIdx).toBeGreaterThan(-1);
    // Precondition check comes before the destructive drop…
    expect(guardIdx).toBeLessThan(dropIdx);
    // …and the drop stays before restoring the constraint.
    expect(dropIdx).toBeLessThan(setNotNullIdx);
  });

  test.skipIf(!DB_REACHABLE)("applies the nullable hash and identity contract in PostgreSQL", async () => {
    const pool = await getTestPool();

    const passwordHashColumn = await pool.query<{ is_nullable: string }>(
      `SELECT is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'users'
          AND column_name = 'password_hash'`,
    );
    expect(passwordHashColumn.rows).toEqual([{ is_nullable: "YES" }]);

    const columns = await pool.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_oauth_identities'`,
    );
    const columnNames = columns.rows.map((row) => row.column_name);
    expect(columnNames).toEqual(
      expect.arrayContaining(["id", "user_id", "provider", "provider_user_id", "email", "created_at"]),
    );

    // UNIQUE (provider, provider_user_id) — assert the two-column unique constraint.
    const uniqueColumns = await pool.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_schema = tc.constraint_schema
          AND kcu.constraint_name = tc.constraint_name
        WHERE tc.table_schema = 'public'
          AND tc.table_name = 'user_oauth_identities'
          AND tc.constraint_type = 'UNIQUE'
        ORDER BY kcu.ordinal_position`,
    );
    expect(uniqueColumns.rows.map((row) => row.column_name)).toEqual(["provider", "provider_user_id"]);

    // user_id FK to users with ON DELETE CASCADE.
    const userFk = await pool.query<{ delete_rule: string }>(
      `SELECT rc.delete_rule
         FROM information_schema.table_constraints tc
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_schema = tc.constraint_schema
          AND rc.constraint_name = tc.constraint_name
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_schema = tc.constraint_schema
          AND kcu.constraint_name = tc.constraint_name
        WHERE tc.table_schema = 'public'
          AND tc.table_name = 'user_oauth_identities'
          AND tc.constraint_type = 'FOREIGN KEY'
          AND kcu.column_name = 'user_id'`,
    );
    expect(userFk.rows).toEqual([{ delete_rule: "CASCADE" }]);
  });
});
