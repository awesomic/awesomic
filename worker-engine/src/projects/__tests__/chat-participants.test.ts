import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { type ChatParticipant, loadChatParticipantSummaries } from "../collaboration.ts";

interface CapturedQuery {
  sql: string;
  params: unknown[];
}

// Stub pool that returns canned participant rows for the single batched query.
// The requester exclusion + task/user joins happen in SQL, so the unit test
// asserts the in-memory grouping / dedupe / sort and the bound parameters.
function stubPool(rows: Array<Record<string, unknown>>): { pool: PgPool; calls: CapturedQuery[] } {
  const calls: CapturedQuery[] = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows };
    },
  } as unknown as PgPool;
  return { pool, calls };
}

const CURRENT_USER = "00000000-0000-4000-8000-000000000000";
const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "22222222-2222-4222-8222-222222222222";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function row(taskId: string, participant: ChatParticipant): Record<string, unknown> {
  return { task_id: taskId, ...participant };
}

describe("loadChatParticipantSummaries", () => {
  test("returns an empty map and issues no query for empty input", async () => {
    const { pool, calls } = stubPool([]);
    const result = await loadChatParticipantSummaries(pool, [], CURRENT_USER);
    expect(result.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("binds the task-id set and current user id, and dedupes the id set", async () => {
    const { pool, calls } = stubPool([]);
    await loadChatParticipantSummaries(pool, [TASK_A, TASK_A, TASK_B], CURRENT_USER);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual([[TASK_A, TASK_B], CURRENT_USER]);
  });

  test("groups participants by task", async () => {
    const alice: ChatParticipant = { user_id: ALICE, name: "Alice", email: "alice@x.io", avatar_url: null };
    const bob: ChatParticipant = { user_id: BOB, name: "Bob", email: "bob@x.io", avatar_url: "http://img/b.png" };
    const { pool } = stubPool([row(TASK_A, alice), row(TASK_A, bob), row(TASK_B, bob)]);
    const result = await loadChatParticipantSummaries(pool, [TASK_A, TASK_B], CURRENT_USER);
    expect(result.get(TASK_A)).toEqual([alice, bob]);
    expect(result.get(TASK_B)).toEqual([bob]);
  });

  test("dedupes a user that appears in both sources for the same task", async () => {
    const alice: ChatParticipant = { user_id: ALICE, name: "Alice", email: "alice@x.io", avatar_url: null };
    // Same user emitted twice (e.g. once as a message author, once as a commenter).
    const { pool } = stubPool([row(TASK_A, alice), row(TASK_A, alice)]);
    const result = await loadChatParticipantSummaries(pool, [TASK_A], CURRENT_USER);
    expect(result.get(TASK_A)).toEqual([alice]);
  });

  test("sorts participants by name, falling back to email", async () => {
    const bob: ChatParticipant = { user_id: BOB, name: "Bob", email: "bob@x.io", avatar_url: null };
    const nameless: ChatParticipant = { user_id: ALICE, name: null, email: "aaron@x.io", avatar_url: null };
    // Fed out of order; "aaron@x.io" (email fallback) sorts before "Bob".
    const { pool } = stubPool([row(TASK_A, bob), row(TASK_A, nameless)]);
    const result = await loadChatParticipantSummaries(pool, [TASK_A], CURRENT_USER);
    expect(result.get(TASK_A)?.map((p) => p.user_id)).toEqual([ALICE, BOB]);
  });
});
