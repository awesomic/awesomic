import { describe, expect, test } from "bun:test";
import type { AnthropicLike } from "@/agent/title-generator.ts";
import { decideTitleAction, regenerateTitle, type TitleUpdaterDeps } from "@/agent/title-updater.ts";

const GENERATED_TITLE = "Fresh auto title";

function fakeClient(reply = GENERATED_TITLE): AnthropicLike & { calls: number; systems: string[] } {
  const client = {
    calls: 0,
    systems: [] as string[],
    messages: {
      create: async (args: { system?: unknown }) => {
        client.calls += 1;
        client.systems.push(String(args.system));
        return { content: [{ type: "text", text: reply }] } as never;
      },
    },
  };
  return client;
}

interface PoolCall {
  sql: string;
  params: unknown[];
}

interface FakeTask {
  title: string | null;
  locked?: boolean;
  userTurns: number;
}

/**
 * Fake pool: answers the title-state read from `task`, returns one brief row so
 * the history is non-empty, and drives the title UPDATE off `updateRows`
 * (the row count the SQL guard would return). Captures every SQL string.
 */
function fakePool(task: FakeTask, updateRows: { id: string; project_id: string | null }[] = []) {
  const calls: PoolCall[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("UPDATE tasks")) return { rows: updateRows };
      if (sql.includes("FROM tasks t")) {
        return { rows: [{ title: task.title, title_locked: task.locked ?? false, user_turns: task.userTurns }] };
      }
      if (sql.includes("FROM task_messages")) {
        return { rows: [{ role: "user", content: "Build me a landing page", created_at: new Date() }] };
      }
      // agent_messages history query
      return { rows: [] };
    },
  };
  return { pool, calls };
}

function busSpy() {
  const sideEvents: { sessionId: string; event: unknown }[] = [];
  const bus = {
    publishSide: (sessionId: string, event: unknown) => {
      sideEvents.push({ sessionId, event });
    },
  };
  return { bus, sideEvents };
}

function deps(pool: unknown, bus: unknown, client: AnthropicLike = fakeClient()): TitleUpdaterDeps {
  return { pool: pool as never, bus: bus as never, client };
}

const input = { taskId: "task-1", sessionId: "sess-1" };

describe("decideTitleAction", () => {
  test("never touches a user-renamed (locked) title", () => {
    for (const userTurns of [1, 2, 6, 12]) {
      expect(decideTitleAction({ title: "My own name", locked: true, userTurns })).toBe("skip");
      expect(
        decideTitleAction({ title: "A long manual title that does not fit the cap", locked: true, userTurns }),
      ).toBe("skip");
    }
  });

  test("names the chat on the first user turn", () => {
    expect(decideTitleAction({ title: "Build me a landing page", locked: false, userTurns: 1 })).toBe("fresh");
    expect(decideTitleAction({ title: null, locked: false, userTurns: 1 })).toBe("fresh");
  });

  test("names it later only while the title is missing or not short (legacy, failed first call)", () => {
    expect(decideTitleAction({ title: null, locked: false, userTurns: 3 })).toBe("fresh");
    expect(decideTitleAction({ title: "  ", locked: false, userTurns: 4 })).toBe("fresh");
    expect(
      decideTitleAction({ title: "Мобільний застосунок для доставки їжі з картою", locked: false, userTurns: 4 }),
    ).toBe("fresh");
  });

  test("keeps a good title between rechecks — the old updater regenerated it every turn", () => {
    const skipped = [2, 3, 4, 5, 7, 8, 11, 13, 23, 25, 47];
    for (const userTurns of skipped) {
      expect(decideTitleAction({ title: "Coffee shop landing", locked: false, userTurns })).toBe("skip");
    }
  });

  test("a title with a balanced inner quote is settled, not renamed every turn", () => {
    for (const title of ['Review "Q3 plan"', "Сайт для «Кава»", "Мобільний «застосунок»"]) {
      expect(decideTitleAction({ title, locked: false, userTurns: 3 })).toBe("skip");
    }
  });

  test("rechecks only at user turns 6, 12, 24, 48, 96", () => {
    const rechecks = Array.from({ length: 100 }, (_, i) => i + 1).filter(
      (userTurns) => decideTitleAction({ title: "Coffee shop landing", locked: false, userTurns }) === "recheck",
    );
    expect(rechecks).toEqual([6, 12, 24, 48, 96]);
  });
});

describe("regenerateTitle", () => {
  test("skip turns make no model call and no UPDATE", async () => {
    const { pool, calls } = fakePool({ title: "Coffee shop landing", userTurns: 3 });
    const { bus, sideEvents } = busSpy();
    const client = fakeClient();

    expect(await regenerateTitle(deps(pool, bus, client), input)).toBeNull();
    expect(client.calls).toBe(0);
    expect(calls.some((c) => c.sql.includes("UPDATE tasks"))).toBe(false);
    expect(sideEvents).toHaveLength(0);
  });

  test("a recheck answered KEEP leaves the title alone", async () => {
    const { pool, calls } = fakePool({ title: "Coffee shop landing", userTurns: 6 });
    const { bus, sideEvents } = busSpy();
    const client = fakeClient("KEEP");

    expect(await regenerateTitle(deps(pool, bus, client), input)).toBeNull();
    expect(client.calls).toBe(1);
    expect(client.systems[0]).toContain("Reply with exactly KEEP");
    expect(calls.some((c) => c.sql.includes("UPDATE tasks"))).toBe(false);
    expect(sideEvents).toHaveLength(0);
  });

  test("a recheck with a new topic renames the chat", async () => {
    const { pool } = fakePool({ title: "Coffee shop landing", userTurns: 12 }, [
      { id: "task-1", project_id: "proj-1" },
    ]);
    const { bus, sideEvents } = busSpy();

    expect(await regenerateTitle(deps(pool, bus, fakeClient("Pitch deck")), input)).toBe("Pitch deck");
    expect(sideEvents).toHaveLength(1);
  });
});

describe("regenerateTitle — manual-rename lock (§44)", () => {
  test("UPDATE guards on title_locked = false and on the title it read", async () => {
    const { pool, calls } = fakePool({ title: "Build me a landing page", userTurns: 1 });
    const { bus } = busSpy();

    await regenerateTitle(deps(pool, bus), input);

    const updateCall = calls.find((c) => c.sql.includes("UPDATE tasks"));
    expect(updateCall).toBeDefined();
    expect(updateCall?.sql).toContain("title_locked = false");
    expect(updateCall?.sql).toContain("title IS NOT DISTINCT FROM $3");
    expect(updateCall?.params).toEqual([GENERATED_TITLE, "task-1", "Build me a landing page"]);
  });

  test("locked task → no model call, no UPDATE, no task_renamed", async () => {
    const { pool, calls } = fakePool({ title: "My name", locked: true, userTurns: 1 });
    const { bus, sideEvents } = busSpy();
    const client = fakeClient();

    expect(await regenerateTitle(deps(pool, bus, client), input)).toBeNull();
    expect(client.calls).toBe(0);
    expect(calls.some((c) => c.sql.includes("UPDATE tasks"))).toBe(false);
    expect(sideEvents).toHaveLength(0);
  });

  test("UPDATE matches 0 rows (locked or renamed meanwhile) → no task_renamed SSE spam", async () => {
    const { pool } = fakePool({ title: "Build me a landing page", userTurns: 1 }, []);
    const { bus, sideEvents } = busSpy();

    expect(await regenerateTitle(deps(pool, bus), input)).toBeNull();
    expect(sideEvents).toHaveLength(0);
  });

  test("unlocked task (UPDATE matches a row) → publishes task_renamed", async () => {
    const { pool } = fakePool({ title: "Build me a landing page", userTurns: 1 }, [
      { id: "task-1", project_id: "proj-1" },
    ]);
    const { bus, sideEvents } = busSpy();

    await regenerateTitle(deps(pool, bus), input);

    expect(sideEvents).toHaveLength(1);
    expect(sideEvents[0]).toEqual({
      sessionId: "sess-1",
      event: { type: "task_renamed", payload: { task_id: "task-1", title: GENERATED_TITLE } },
    });
  });

  test("a rename also sends the project's chats-changed hint, so the chat list shows it live", async () => {
    const { pool } = fakePool({ title: "Build me a landing page", userTurns: 1 }, [
      { id: "task-1", project_id: "proj-1" },
    ]);
    const { bus } = busSpy();
    const notified: string[] = [];
    const notifyChatsChanged = async (projectId: string) => {
      notified.push(projectId);
    };

    await regenerateTitle({ ...deps(pool, bus), notifyChatsChanged }, input);
    expect(notified).toEqual(["proj-1"]);

    // No rename (0 rows) → no hint; a failing hint never fails the title run.
    const { pool: unchanged } = fakePool({ title: "Build me a landing page", userTurns: 1 }, []);
    await regenerateTitle({ ...deps(unchanged, bus), notifyChatsChanged }, input);
    expect(notified).toEqual(["proj-1"]);
    const { pool: renamed } = fakePool({ title: "Build me a landing page", userTurns: 1 }, [
      { id: "task-1", project_id: "proj-1" },
    ]);
    const failing = async () => {
      throw new Error("redis down");
    };
    expect(await regenerateTitle({ ...deps(renamed, bus), notifyChatsChanged: failing }, input)).toBe(GENERATED_TITLE);
  });
});

describe("regenerateTitle — mention tokens", () => {
  test("the model reads tagged people and projects as @name, never their ids", async () => {
    const userId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const projectId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const requests: string[] = [];
    const client: AnthropicLike = {
      messages: {
        create: async (args: unknown) => {
          requests.push(JSON.stringify(args));
          return { content: [{ type: "text", text: GENERATED_TITLE }] } as never;
        },
      },
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("UPDATE tasks")) return { rows: [] };
        if (sql.includes("FROM tasks t")) return { rows: [{ title: null, title_locked: false, user_turns: 1 }] };
        if (sql.includes("FROM task_messages")) return { rows: [] };
        return {
          rows: [
            {
              role: "user",
              message_type: "message",
              content: { text: `Ask [@Ann](/u/${userId}) about [@Dev Site](/projects/${projectId})` },
              created_at: new Date(),
            },
          ],
        };
      },
    };
    await regenerateTitle(deps(pool, busSpy().bus, client), input);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("Ask @Ann about @Dev Site");
    expect(requests[0]).not.toContain(userId);
    expect(requests[0]).not.toContain(projectId);
  });
});
