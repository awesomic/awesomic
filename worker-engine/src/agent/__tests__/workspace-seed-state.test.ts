import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  clearWorkspaceSeedCreateIntent,
  loadWorkspaceSeedStateForSession,
  parseWorkspaceSeedState,
  promoteWorkspaceSeedHostOwnership,
  recordWorkspaceSeedCreateIntent,
  relinquishWorkspaceSeedPath,
  selectWorkspaceSeedState,
  WORKSPACE_SEED_STATE_PROVIDER_OPTION,
} from "../workspace-seed-state.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const SECOND_SESSION_ID = "33333333-3333-4333-8333-333333333333";
const BRIEF_HASH = "a".repeat(64);
const DESIGN_HASH = "b".repeat(64);

describe("workspace seed state parser", () => {
  test("accepts the versioned host-owned/relinquished envelope", () => {
    expect(
      parseWorkspaceSeedState({
        version: 1,
        revision: 7,
        files: {
          "brief.md": { ownership: "host_owned", sha256: BRIEF_HASH },
          "design.md": { ownership: "relinquished" },
        },
        pending_create: { path: "design.md", sha256: DESIGN_HASH },
      }),
    ).toEqual({
      version: 1,
      revision: 7,
      files: {
        "brief.md": { ownership: "host_owned", sha256: BRIEF_HASH },
        "design.md": { ownership: "relinquished" },
      },
      pending_create: { path: "design.md", sha256: DESIGN_HASH },
    });
  });

  test("rejects malformed versions, revisions, paths, hashes, and ownership", () => {
    for (const raw of [
      null,
      { version: 2, revision: 1, files: {} },
      { version: 1, revision: 0, files: {} },
      { version: 1, revision: 1, files: { "other.md": { ownership: "relinquished" } } },
      { version: 1, revision: 1, files: { "brief.md": { ownership: "host_owned", sha256: "bad" } } },
      { version: 1, revision: 1, files: { "brief.md": { ownership: "unknown" } } },
      { version: 1, revision: 1, files: {}, pending_create: { path: "../brief.md", sha256: BRIEF_HASH } },
      { version: 1, revision: 1, files: {}, unexpected: true },
    ]) {
      expect(parseWorkspaceSeedState(raw)).toBeNull();
    }
  });

  test("selects the unique highest revision across active and archived rows", () => {
    expect(
      selectWorkspaceSeedState([
        {
          version: 1,
          revision: 2,
          files: { "brief.md": { ownership: "host_owned", sha256: BRIEF_HASH } },
        },
        {
          version: 1,
          revision: 5,
          files: { "design.md": { ownership: "relinquished" } },
        },
      ]),
    ).toEqual({
      kind: "trusted",
      state: {
        version: 1,
        revision: 5,
        files: { "design.md": { ownership: "relinquished" } },
      },
    });
  });

  test("fails safe for malformed state or duplicate-highest revisions", () => {
    expect(
      selectWorkspaceSeedState([
        { version: 1, revision: 2, files: {} },
        { version: 1, revision: 3, files: {} },
        { version: 1, revision: 3, files: { "brief.md": { ownership: "relinquished" } } },
      ]),
    ).toEqual({ kind: "invalid" });
    expect(selectWorkspaceSeedState([{ version: 1, revision: "3", files: {} }])).toEqual({ kind: "invalid" });
    expect(selectWorkspaceSeedState([undefined, null])).toEqual({ kind: "missing" });
  });
});

describe("workspace seed state persistence", () => {
  test("writes monotonic revisions under a task lock and preserves unrelated provider options", async () => {
    const pool = new SeedStatePool([
      {
        id: SESSION_ID,
        providerOptions: { runtime_key: "keep-me" },
      },
    ]);

    const pending = await recordWorkspaceSeedCreateIntent(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      path: "brief.md",
      sha256: BRIEF_HASH,
    });
    expect(pending.revision).toBe(1);
    expect(pending.pending_create).toEqual({ path: "brief.md", sha256: BRIEF_HASH });

    const promoted = await promoteWorkspaceSeedHostOwnership(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      path: "brief.md",
      sha256: BRIEF_HASH,
    });
    expect(promoted).toEqual({
      version: 1,
      revision: 2,
      files: { "brief.md": { ownership: "host_owned", sha256: BRIEF_HASH } },
    });
    expect(pool.sessions.get(SESSION_ID)).toMatchObject({
      runtime_key: "keep-me",
      [WORKSPACE_SEED_STATE_PROVIDER_OPTION]: promoted,
    });
    expect(pool.taskLockCount).toBe(2);
    expect(pool.lastUpdateSql).toContain("jsonb_set");
  });

  test("loads archived state after a provider switch and never rolls revision backward", async () => {
    const pool = new SeedStatePool([
      {
        id: SESSION_ID,
        providerOptions: {
          [WORKSPACE_SEED_STATE_PROVIDER_OPTION]: {
            version: 1,
            revision: 8,
            files: { "brief.md": { ownership: "host_owned", sha256: BRIEF_HASH } },
          },
        },
      },
      {
        id: SECOND_SESSION_ID,
        providerOptions: {},
      },
    ]);

    const relinquished = await relinquishWorkspaceSeedPath(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SECOND_SESSION_ID,
      path: "brief.md",
    });
    expect(relinquished.revision).toBe(9);
    expect(relinquished.files["brief.md"]).toEqual({ ownership: "relinquished" });

    const loaded = await loadWorkspaceSeedStateForSession(pool as unknown as PgPool, SECOND_SESSION_ID);
    expect(loaded).toEqual({ kind: "trusted", state: relinquished });
  });

  test("clears only the matching pending intent", async () => {
    const pool = new SeedStatePool([{ id: SESSION_ID, providerOptions: {} }]);
    await recordWorkspaceSeedCreateIntent(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      path: "design.md",
      sha256: DESIGN_HASH,
    });
    const cleared = await clearWorkspaceSeedCreateIntent(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      path: "design.md",
    });
    expect(cleared.pending_create).toBeUndefined();
    expect(cleared.revision).toBe(2);
  });

  test("serializes concurrent writers so revisions only move forward", async () => {
    const pool = new SeedStatePool([{ id: SESSION_ID, providerOptions: {} }]);
    const [brief, design] = await Promise.all([
      relinquishWorkspaceSeedPath(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        path: "brief.md",
      }),
      relinquishWorkspaceSeedPath(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        path: "design.md",
      }),
    ]);
    expect([brief.revision, design.revision].sort()).toEqual([1, 2]);
    expect(pool.sessions.get(SESSION_ID)?.[WORKSPACE_SEED_STATE_PROVIDER_OPTION]).toMatchObject({
      revision: 2,
      files: {
        "brief.md": { ownership: "relinquished" },
        "design.md": { ownership: "relinquished" },
      },
    });
  });
});

interface SessionFixture {
  id: string;
  providerOptions: Record<string, unknown>;
}

class SeedStatePool {
  readonly sessions = new Map<string, Record<string, unknown>>();
  taskLockCount = 0;
  lastUpdateSql = "";
  private transactionTail: Promise<void> = Promise.resolve();

  constructor(fixtures: SessionFixture[]) {
    for (const fixture of fixtures) this.sessions.set(fixture.id, structuredClone(fixture.providerOptions));
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.includes("JOIN agent_sessions AS candidate")) {
      const anchorId = String(params[0]);
      if (!this.sessions.has(anchorId)) return { rows: [], rowCount: 0 };
      const rows = [...this.sessions.values()].map((provider_options) => ({ provider_options })) as T[];
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Unexpected pool query: ${normalized}`);
  }

  async connect() {
    let unlock: (() => void) | null = null;
    return {
      query: async <T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> => {
        const normalized = sql.replace(/\s+/g, " ").trim();
        if (normalized === "BEGIN") {
          const prior = this.transactionTail;
          this.transactionTail = new Promise<void>((resolve) => {
            unlock = resolve;
          });
          await prior;
          return { rows: [], rowCount: 0 };
        }
        if (normalized === "COMMIT" || normalized === "ROLLBACK") {
          unlock?.();
          unlock = null;
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("FROM tasks") && normalized.includes("FOR UPDATE")) {
          this.taskLockCount++;
          return { rows: [{ id: TASK_ID }] as T[], rowCount: 1 };
        }
        if (normalized.includes("FROM agent_sessions") && normalized.includes("FOR UPDATE")) {
          const rows = [...this.sessions].map(([id, provider_options]) => ({ id, provider_options })) as T[];
          return { rows, rowCount: rows.length };
        }
        if (normalized.startsWith("UPDATE agent_sessions") && normalized.includes("jsonb_set")) {
          this.lastUpdateSql = normalized;
          const sessionId = String(params[0]);
          const state = JSON.parse(String(params[2])) as Record<string, unknown>;
          const current = this.sessions.get(sessionId);
          if (!current) return { rows: [], rowCount: 0 };
          current[String(params[1])] = state;
          return { rows: [{ provider_options: current }] as T[], rowCount: 1 };
        }
        throw new Error(`Unexpected client query: ${normalized}`);
      },
      release() {},
    };
  }
}
