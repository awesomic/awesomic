import { expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { readWorkItemBoard } from "./work-item-board.ts";

const ctx = { userId: "u", teamId: "t", teamRole: "owner", userRole: "user" } as AuthContext;

function fakePool(fail: { query?: boolean; rollback?: boolean }) {
  const statements: string[] = [];
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql.startsWith("WITH") ? "BOARD" : sql);
      if (fail.query && sql.startsWith("WITH")) throw new Error("board failed");
      if (fail.rollback && sql === "ROLLBACK") throw new Error("connection lost");
      return { rows: [] };
    },
    release: (error?: unknown) => void released.push(error),
  };
  return { pool: { connect: async () => client } as never, statements, released };
}

test("a failed board read rolls back and gives the client back", async () => {
  const { pool, statements, released } = fakePool({ query: true });
  await expect(readWorkItemBoard(pool, ctx, [], null, 0, 20, null)).rejects.toThrow("board failed");
  expect(statements).toEqual(["BEGIN READ ONLY", "SET LOCAL jit = off", "BOARD", "ROLLBACK"]);
  expect(released).toEqual([undefined]);
});

test("a connection that cannot roll back is released as broken, so the pool drops it", async () => {
  const { pool, released } = fakePool({ query: true, rollback: true });
  await expect(readWorkItemBoard(pool, ctx, [], null, 0, 20, null)).rejects.toThrow("board failed");
  expect(released).toHaveLength(1);
  expect((released[0] as Error).message).toBe("connection lost");
});
