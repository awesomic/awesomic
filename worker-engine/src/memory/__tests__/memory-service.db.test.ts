import { afterAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import { createMemoryService } from "../memory-service.ts";

const DB_REACHABLE = await (async () => {
  if (!(await isDbReachable())) return false;
  try {
    const pool = await getTestPool();
    await pool.query("SELECT source_kind, revision FROM personal_memory LIMIT 0");
    return true;
  } catch {
    return false;
  }
})();

async function syntheticUserWithMemory() {
  const pool = await getTestPool();
  const nonce = crypto.randomUUID();
  const user = await pool.query<{ id: string }>(
    "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'synthetic-memory-test', 'Memory Test', TRUE) RETURNING id",
    [`memory-${nonce}@example.test`],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("synthetic memory user was not created");
  const memory = await pool.query<{ id: string }>(
    `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind)
     VALUES ($1,'profile','Product lead',encode(digest('Product lead','sha256'),'hex'),'manual_import') RETURNING id`,
    [userId],
  );
  const memoryId = memory.rows[0]?.id;
  if (!memoryId) throw new Error("synthetic Memory row was not created");
  await pool.query(
    "INSERT INTO personal_memory_versions (memory_id,revision,category,content,source_kind) VALUES ($1,1,'profile','Product lead','manual_import')",
    [memoryId],
  );
  await pool.query(
    "INSERT INTO personal_memory_state (user_id, revision) VALUES ($1, 1) ON CONFLICT (user_id) DO UPDATE SET revision=1",
    [userId],
  );
  return { pool, userId, memoryId };
}

describe.skipIf(!DB_REACHABLE)("personal memory persistence", () => {
  test("serializes concurrent edit/delete through aggregate revision CAS", async () => {
    const { pool, userId, memoryId } = await syntheticUserWithMemory();
    try {
      const service = createMemoryService(pool);
      const results = await Promise.allSettled([
        service.update(userId, memoryId, undefined, "Design lead", 1),
        service.remove(userId, memoryId, 1),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(
        String((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason),
      ).toContain("memory_revision_conflict");
      expect((await service.list(userId)).revision).toBe(2);
    } finally {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });

  test("hard delete removes every content-bearing retained version", async () => {
    const { pool, userId, memoryId } = await syntheticUserWithMemory();
    try {
      const service = createMemoryService(pool);
      const updated = await service.update(userId, memoryId, undefined, "Design lead", 1);
      await service.remove(userId, memoryId, updated.revision);
      expect((await pool.query("SELECT 1 FROM personal_memory_versions WHERE memory_id=$1", [memoryId])).rowCount).toBe(
        0,
      );
    } finally {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });
});

afterAll(async () => {
  await teardownPool();
});
