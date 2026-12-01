import { describe, expect, test } from "bun:test";
import { createProjectChatsDeliveryReconciler } from "../project-chats-delivery-reconciler.ts";

describe("project chat delivery reconciler", () => {
  test("re-enqueues committed notes with their stable queue identity", async () => {
    const jobs: Record<string, unknown>[] = [];
    const reconciler = createProjectChatsDeliveryReconciler({
      pool: {
        async query() {
          return {
            rows: [
              {
                session_id: "session-1",
                task_id: "task-1",
                destination_turn_id: "turn-1",
                text: "Decision from the source chat: blue.",
                author_id: "user-1",
                author_name: "A teammate",
                accepted_at_stop_generation: 2,
                payer_team_id: "team-admitted",
              },
            ],
          };
        },
      } as never,
      queue: {
        enqueueAgentTurn: async (input) => {
          jobs.push(input);
        },
      },
    });

    await expect(reconciler.runOnce()).resolves.toBe(1);
    expect(jobs).toEqual([
      {
        sessionId: "session-1",
        taskId: "task-1",
        messageId: "turn-1",
        queuedUserMessage: "Decision from the source chat: blue.",
        queuedUserAuthor: { id: "user-1", email: "", name: "A teammate", avatarUrl: null },
        actorUserId: "user-1",
        payerTeamId: "team-admitted",
        projectChatDeliveryDepth: 1,
        acceptedAtStopGeneration: 2,
      },
    ]);
  });

  test("a re-enqueued note's turn carries its source turn's media fact, and only a valid one", async () => {
    const jobs: Record<string, unknown>[] = [];
    const row = (turn: string, policy: unknown) => ({
      session_id: "session-1",
      task_id: "task-1",
      destination_turn_id: turn,
      text: "Make the hero image.",
      author_id: "user-1",
      author_name: "A teammate",
      accepted_at_stop_generation: null,
      studio_media_policy: policy,
    });
    const reconciler = createProjectChatsDeliveryReconciler({
      pool: {
        async query(sql: string) {
          return sql.includes("agentPost")
            ? {
                rows: [
                  row("turn-1", { kind: "standard" }),
                  row("turn-2", null),
                  row("turn-3", { kind: "standard", extra: true }),
                ],
              }
            : { rows: [] };
        },
      } as never,
      queue: { enqueueAgentTurn: async (input) => void jobs.push(input) },
    });

    await reconciler.runOnce();
    expect(jobs.map((job) => [job.messageId, job.studioMediaPolicy])).toEqual([
      ["turn-1", { kind: "standard" }],
      ["turn-2", undefined],
      ["turn-3", undefined],
    ]);
  });

  test("keeps scanning when one pending delivery fails", async () => {
    const jobs: string[] = [];
    const reconciler = createProjectChatsDeliveryReconciler({
      pool: {
        async query() {
          return {
            rows: [
              {
                session_id: "session-1",
                task_id: "task-1",
                destination_turn_id: "turn-1",
                text: "one",
                author_id: "u",
                author_name: "One",
              },
              {
                session_id: "session-2",
                task_id: "task-2",
                destination_turn_id: "turn-2",
                text: "two",
                author_id: "u",
                author_name: "Two",
              },
            ],
          };
        },
      } as never,
      queue: {
        enqueueAgentTurn: async (input) => {
          if (input.messageId === "turn-1") throw new Error("redis unavailable");
          jobs.push(input.messageId);
        },
      },
    });

    await expect(reconciler.runOnce()).resolves.toBe(1);
    expect(jobs).toEqual(["turn-2"]);
  });

  test("contains a pending-delivery query failure so the next scan can run", async () => {
    let queries = 0;
    const reconciler = createProjectChatsDeliveryReconciler({
      pool: {
        async query() {
          queries += 1;
          throw new Error("database unavailable");
        },
      } as never,
      queue: { enqueueAgentTurn: async () => {} },
    });

    await expect(reconciler.runOnce()).resolves.toBe(0);
    await expect(reconciler.runOnce()).resolves.toBe(0);
    expect(queries).toBe(2);
  });
});
