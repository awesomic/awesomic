import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/420-admin-operations.sql").text();
const DOWN = await Bun.file("src/db/migrations/420-admin-operations.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("420 admin_operations migration", () => {
  test.skipIf(!DB_REACHABLE)(
    "one row per key, only the named statuses, a payload hash always, finished exactly when not pending, kept after the admin goes",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `admin_ops_420_${randomUUID().replaceAll("-", "")}`;
      const refusalCode = async (savepoint: string, sql: string, params: unknown[]) => {
        await client.query(`SAVEPOINT ${savepoint}`);
        const code = await client.query(sql, params).then(
          () => null,
          (error: { code?: string }) => error.code ?? "unknown",
        );
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        return code;
      };
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query(`CREATE TABLE ${schema}.users (id UUID PRIMARY KEY)`);
        await client.query(UP);
        await client.query(UP);

        // The CHECK names exactly these statuses (the module's list is pinned to it in its domain test).
        const check = await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
            WHERE conname = 'admin_operations_status_check' AND connamespace = $1::regnamespace`,
          [schema],
        );
        const allowed = [...(check.rows[0]?.def ?? "").matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]);
        expect(allowed.sort()).toEqual(["failed", "pending", "succeeded"]);

        const admin = randomUUID();
        await client.query(`INSERT INTO ${schema}.users (id) VALUES ($1)`, [admin]);
        const insert = `INSERT INTO ${schema}.admin_operations
            (idempotency_key, kind, initiator_user_id, target_type, target_id, payload_hash, status, finished_at)
          VALUES ($1, 'project.rename', $2, 'project', 'p1', 'hash', $3, $4)`;
        await client.query(insert, ["key-1", admin, "pending", null]);

        expect(await refusalCode("dup_key", insert, ["key-1", admin, "pending", null])).toBe("23505");
        expect(await refusalCode("bad_status", insert, ["key-2", admin, "cancelled", new Date()])).toBe("23514");
        expect(await refusalCode("pending_finished", insert, ["key-3", admin, "pending", new Date()])).toBe("23514");
        expect(await refusalCode("done_unfinished", insert, ["key-4", admin, "succeeded", null])).toBe("23514");
        // A record always names the inputs its key was used with.
        const noPayloadHash = `INSERT INTO ${schema}.admin_operations
            (idempotency_key, kind, initiator_user_id, target_type, target_id) VALUES ($1, 'project.archive', $2, 'project', 'p1')`;
        expect(await refusalCode("no_payload_hash", noPayloadHash, ["key-5", admin])).toBe("23502");

        await client.query(`DELETE FROM ${schema}.users WHERE id = $1`, [admin]);
        const kept = await client.query(`SELECT 1 FROM ${schema}.admin_operations WHERE idempotency_key = 'key-1'`);
        expect(kept.rows).toHaveLength(0);

        await client.query(DOWN);
        const table = await client.query(
          "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'admin_operations'",
          [schema],
        );
        expect(table.rows).toHaveLength(0);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
