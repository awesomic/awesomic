import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createMemoryService, MEMORY_LIMIT_BYTES, type MemoryItem } from "../memory-service.ts";

const USER = "11111111-1111-4111-8111-111111111111";

function row(id: string, category: MemoryItem["category"], content: string): MemoryItem {
  return { id, category, content, created_at: "2026-09-09T00:00:00.000Z", updated_at: "2026-09-09T00:00:00.000Z" };
}

function memoryPool(initial: MemoryItem[] = []) {
  const records = [...initial];
  const calls: string[] = [];
  let aggregateRevision = 1;
  let transferCount = 0;
  let repeatedTransferItem: MemoryItem | null = null;
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.startsWith("WITH next_revision")) {
        aggregateRevision += 1;
        return { rows: [{ revision: aggregateRevision }], rowCount: 1 };
      }
      if (sql.startsWith("INSERT INTO personal_memory_state")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT revision FROM personal_memory_state")) {
        return { rows: [{ revision: aggregateRevision }], rowCount: 1 };
      }
      if (sql.includes("personal_memory_versions")) return { rows: [], rowCount: 1 };
      if (sql.includes("FROM memory_transfer_actions") && sql.includes("FOR UPDATE")) {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (sql.includes("FROM memory_transfer_saves transfer_save")) {
        return { rows: repeatedTransferItem ? [repeatedTransferItem] : [], rowCount: repeatedTransferItem ? 1 : 0 };
      }
      if (sql.includes("COUNT(*)::text AS count FROM memory_transfer_saves")) {
        return { rows: [{ count: String(transferCount) }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO memory_transfer_saves")) {
        transferCount += 1;
        repeatedTransferItem = records.find((candidate) => candidate.id === params[0]) ?? null;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER }], rowCount: 1 };
      if (sql.startsWith("DELETE FROM personal_memory")) {
        const index = records.findIndex((candidate) => candidate.id === params[0]);
        if (index < 0) return { rows: [], rowCount: 0 };
        records.splice(index, 1);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("WHERE id = $1 AND user_id = $2")) {
        const item = records.find((candidate) => candidate.id === params[0]);
        return { rows: item ? [item] : [], rowCount: item ? 1 : 0 };
      }
      if (sql.startsWith("SELECT id, category, content")) return { rows: [...records], rowCount: records.length };
      if (sql.startsWith("INSERT INTO personal_memory")) {
        const item = {
          ...row(`memory-${records.length + 1}`, params[1] as MemoryItem["category"], params[2] as string),
          source_kind: "agent_explicit",
          source_message_id: params[5] as string,
          revision: 1,
        };
        records.push(item);
        return { rows: [item], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE personal_memory")) {
        const index = records.findIndex((candidate) => candidate.id === params[3]);
        if (index < 0) return { rows: [], rowCount: 0 };
        const current = records[index];
        if (!current) throw new Error("expected test memory record");
        const item = row(current.id, params[0] as MemoryItem["category"], params[1] as string);
        records[index] = item;
        return { rows: [item], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  };
  return {
    records,
    calls,
    setTransferCount: (count: number) => {
      transferCount = count;
    },
    pool: { connect: async () => client, query: client.query } as unknown as PgPool,
  };
}

function transactionSetupFailurePool(failure: "begin" | "lock") {
  const calls: string[] = [];
  let released = 0;
  const client = {
    async query(sql: string) {
      calls.push(sql);
      if (sql === "BEGIN" && failure === "begin") throw new Error("begin_failed");
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") throw new Error("rollback_failed");
      if (sql.includes("SELECT id FROM users") && failure === "lock") throw new Error("lock_failed");
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {
      released += 1;
    },
  };
  return {
    calls,
    get released() {
      return released;
    },
    pool: { connect: async () => client } as unknown as PgPool,
  };
}

const transactionWriters = [
  (service: ReturnType<typeof createMemoryService>) => service.saveExplicit(USER, "profile", "Product lead", null),
  (service: ReturnType<typeof createMemoryService>) => service.update(USER, "memory-1", "profile", "Product lead", 1),
  (service: ReturnType<typeof createMemoryService>) => service.remove(USER, "memory-1", 1),
] as const;

describe("personal memory service", () => {
  for (const failure of ["begin", "lock"] as const) {
    for (const [index, writer] of transactionWriters.entries()) {
      test(`releases client and safely handles ${failure} failure for writer ${index + 1}`, async () => {
        const harness = transactionSetupFailurePool(failure);
        await expect(writer(createMemoryService(harness.pool))).rejects.toThrow(`${failure}_failed`);
        expect(harness.released).toBe(1);
        expect(harness.calls).toContain("ROLLBACK");
      });
    }
  }

  test("serializes an explicit save on both user and aggregate state rows", async () => {
    const { pool, calls } = memoryPool();
    await expect(
      createMemoryService(pool).saveExplicit(USER, "profile", "Product lead", "message-1"),
    ).resolves.toMatchObject({ duplicate: false, revision: 2, admission_tokens: expect.any(Number) });
    expect(calls.some((sql) => sql.includes("SELECT id FROM users WHERE id = $1 FOR UPDATE"))).toBe(true);
    expect(calls.some((sql) => sql.includes("personal_memory_state") && sql.includes("FOR UPDATE"))).toBe(true);
  });

  test("records transfer provenance in the same transaction as the Memory save", async () => {
    const { pool, calls } = memoryPool();
    await createMemoryService(pool).saveExplicit(USER, "profile", "Product lead", "message-1", {
      actionId: "action-1",
      teamId: "team-1",
      sourceMessageId: "message-1",
      sourceMessageKey: "message-1",
    });
    expect(calls.some((sql) => sql.includes("INSERT INTO personal_memory") && sql.includes("source_kind"))).toBe(true);
    expect(calls.some((sql) => sql.includes("INSERT INTO memory_transfer_saves"))).toBe(true);
    expect(calls.some((sql) => sql.includes("ON CONFLICT") && sql.includes("memory_transfer_saves"))).toBe(false);
  });

  test("returns the first transfer save when the same content is repeated in another category", async () => {
    const { pool, records } = memoryPool();
    const service = createMemoryService(pool);
    const transfer = {
      actionId: "action-1",
      teamId: "team-1",
      sourceMessageId: "message-1",
      sourceMessageKey: "message-1",
    };
    const first = await service.saveExplicit(USER, "profile", "Product lead", "message-1", transfer);
    const repeated = await service.saveExplicit(USER, "preferences", "Product lead", "message-1", transfer);
    expect(repeated).toMatchObject({ duplicate: true, item: { id: first.item.id, category: "profile" } });
    expect(records).toHaveLength(1);
  });

  test("rejects a new transfer save at the serialized twenty-record limit", async () => {
    const fixture = memoryPool();
    fixture.setTransferCount(20);
    await expect(
      createMemoryService(fixture.pool).saveExplicit(USER, "profile", "One more", "message-1", {
        actionId: "action-1",
        teamId: "team-1",
        sourceMessageId: "message-1",
        sourceMessageKey: "message-1",
      }),
    ).rejects.toThrow("transfer_memory_limit_exceeded");
    expect(fixture.records).toHaveLength(0);
    expect(fixture.calls.at(-1)).toBe("ROLLBACK");
  });

  test("uses the same canonicalizer and aggregate render budget for PATCH", async () => {
    const { pool, calls, records } = memoryPool([row("one", "preferences", "Keep answers concise")]);
    const service = createMemoryService(pool);
    await expect(service.update(USER, "one", "topics", undefined, 1)).resolves.toMatchObject({
      item: { category: "topics", content: "Keep answers concise" },
      rendered_limit_bytes: MEMORY_LIMIT_BYTES,
    });
    expect(calls).toContain("BEGIN");
    expect(calls.some((sql) => sql.includes("SELECT id FROM users WHERE id = $1 FOR UPDATE"))).toBe(true);
    expect(records[0]?.category).toBe("topics");

    await expect(service.update(USER, "one", undefined, "  Keep\r\nanswers concise  ", 2)).resolves.toMatchObject({
      item: { content: "Keep\nanswers concise" },
    });
    await expect(service.update(USER, "one", undefined, "  ", 1)).rejects.toThrow("memory_content_empty");
  });

  test("requires aggregate CAS for edit/delete and increments the state atomically", async () => {
    const { pool, records } = memoryPool([row("one", "preferences", "Keep answers concise")]);
    const service = createMemoryService(pool);
    await expect(service.update(USER, "one", undefined, "New value")).rejects.toMatchObject({
      message: "memory_revision_required",
      current_revision: 1,
    });
    await expect(service.remove(USER, "one", 0)).rejects.toMatchObject({
      message: "memory_revision_conflict",
      current_revision: 1,
    });
    await expect(service.update(USER, "one", undefined, "New value", 1)).resolves.toMatchObject({ revision: 2 });
    await expect(service.remove(USER, "one", 1)).rejects.toMatchObject({
      message: "memory_revision_conflict",
      current_revision: 2,
    });
    await expect(service.remove(USER, "one", 2)).resolves.toEqual({ revision: 3 });
    expect(records).toEqual([]);
  });

  test("rejects an edit that would collide with another category-and-content record", async () => {
    const { pool, calls } = memoryPool([
      row("one", "preferences", "Keep answers concise"),
      row("two", "topics", "Keep answers concise"),
    ]);
    await expect(createMemoryService(pool).update(USER, "one", "topics", undefined, 1)).rejects.toThrow(
      "memory_duplicate",
    );
    expect(calls.at(-1)).toBe("ROLLBACK");
  });

  test("rejects a PATCH that would make the escaped prompt exceed the active-memory budget", async () => {
    const records = Array.from({ length: 20 }, (_, index) => row(`memory-${index}`, "topics", "x".repeat(2048)));
    const { pool, calls } = memoryPool(records);
    await expect(createMemoryService(pool).update(USER, "memory-0", undefined, "y".repeat(2048), 1)).rejects.toThrow(
      "memory_budget_exceeded",
    );
    expect(calls.at(-1)).toBe("ROLLBACK");
  });
});
