import { describe, expect, spyOn, test } from "bun:test";
import type { SendMessageInput } from "../../../api/agent-session";
import type { BriefPlan } from "../../../api/brief-planner";
import { ApiError } from "../../../api/client";
import { sendNewChatFirstTurn } from "../new-chat-initial-submit";

/**
 * The new task's first turn (AWE-243): with the planner off it is sent as
 * today; with it on it waits for "Build my version" and carries the same body.
 */

const message: SendMessageInput = {
  taskId: "task-1",
  content: "A landing page for the bakery",
  provider: "claude",
  model: "claude-sonnet-4-5",
  reasoningEffort: "medium",
  attachments: [
    {
      type: "file",
      fileId: "11111111-1111-4111-8111-111111111111",
      name: "logo.png",
      mimeType: "image/png",
      insertAt: 21,
    },
  ],
  skillIds: ["22222222-2222-4222-8222-222222222222"],
  skillPlacements: [{ skillId: "22222222-2222-4222-8222-222222222222", insertAt: 4 }],
  appIds: ["44444444-4444-4444-8444-444444444444"],
};

const turn = { prompt: "A landing page", modelId: null, message, idempotencyKey: "key-1" };
const plan = { taskId: "task-1", status: "planning" } as BriefPlan;
const skipped = { skipped: true, briefContext: null } as const;

function recorder() {
  const sends: Array<{ input: SendMessageInput; key: string }> = [];
  const send = async (input: SendMessageInput, options: { idempotencyKey: string }) => {
    sends.push({ input, key: options.idempotencyKey });
    return { sessionId: "session-1" };
  };
  return { sends, send };
}

describe("the new task's first turn", () => {
  test("the planner off: the message goes out as today, under the attempt's key", async () => {
    const { sends, send } = recorder();
    const outcome = await sendNewChatFirstTurn(turn, { start: async () => skipped, send });
    expect(outcome).toEqual({ kind: "sent", sessionId: "session-1", held: false });
    expect(sends).toEqual([{ input: message, key: "key-1" }]);
  });

  test("a request that needed no questions goes out with the team's brand after the words, positions unmoved", async () => {
    const { sends, send } = recorder();
    const brief = "--- Brief ---\nBrand (the team's saved brand):\n<brand>name: Roastery</brand>";
    const outcome = await sendNewChatFirstTurn(turn, {
      start: async () => ({ skipped: true, briefContext: brief }),
      send,
    });
    expect(outcome).toEqual({ kind: "sent", sessionId: "session-1", held: false });
    expect(sends).toEqual([{ input: { ...message, content: `${message.content}\n\n${brief}` }, key: "key-1" }]);
    // The file still sits where the person put it in their words.
    expect(sends[0]?.input.attachments).toEqual(message.attachments);
  });

  test("the planner on: nothing is sent, and the planner keeps the same body the direct send carries", async () => {
    const { sends, send } = recorder();
    const starts: unknown[] = [];
    const outcome = await sendNewChatFirstTurn(turn, {
      start: async (taskId, input) => {
        starts.push({ taskId, ...input });
        return plan;
      },
      send,
    });
    expect(outcome).toEqual({ kind: "planned" });
    expect(sends).toHaveLength(0);
    const { taskId: _taskId, ...body } = message;
    expect(starts).toEqual([{ taskId: "task-1", prompt: "A landing page", modelId: null, submission: body }]);
  });

  test("a start that failed but did plan keeps the message back", async () => {
    const { sends, send } = recorder();
    const outcome = await sendNewChatFirstTurn(turn, {
      start: async () => {
        throw new Error("network");
      },
      reconcile: async () => plan,
      send,
    });
    expect(outcome).toEqual({ kind: "planned" });
    expect(sends).toHaveLength(0);
  });

  test("a start that failed with no plan behind it keeps today's send", async () => {
    const { sends, send } = recorder();
    const outcome = await sendNewChatFirstTurn(turn, {
      start: async () => {
        throw new Error("403 Forbidden");
      },
      reconcile: async () => {
        throw new Error("404");
      },
      send,
    });
    expect(outcome.kind).toBe("sent");
    expect(sends).toHaveLength(1);
  });

  test("a task copied from a Trend starts the planner as a remix of it, naming the Trend and no title", async () => {
    const { sends, send } = recorder();
    const starts: unknown[] = [];
    await sendNewChatFirstTurn(
      { ...turn, trendItemId: "trend-1" },
      {
        start: async (_taskId, input) => {
          starts.push(input.source);
          return plan;
        },
        send,
      },
    );
    expect(starts).toEqual([{ kind: "remix", galleryItemId: "trend-1" }]);
    expect(sends).toHaveLength(0);
  });

  test("a remix with the planner off goes out exactly as today", async () => {
    const { sends, send } = recorder();
    const outcome = await sendNewChatFirstTurn(
      { ...turn, trendItemId: "trend-1" },
      { start: async () => skipped, send },
    );
    expect(outcome).toEqual({ kind: "sent", sessionId: "session-1", held: false });
    expect(sends).toEqual([{ input: message, key: "key-1" }]);
  });

  test("a remix the server refused is logged with its status, and the message still goes out", async () => {
    const { sends, send } = recorder();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outcome = await sendNewChatFirstTurn(
        { ...turn, trendItemId: "trend-1" },
        {
          start: async () => {
            throw new ApiError({ status: 409, body: { error: "not a remix" } });
          },
          reconcile: async () => {
            throw new Error("404");
          },
          send,
        },
      );
      expect(outcome.kind).toBe("sent");
      expect(sends).toHaveLength(1);
      expect(warn.mock.calls[0]?.[1]).toBe(409);
    } finally {
      warn.mockRestore();
    }
  });
});
