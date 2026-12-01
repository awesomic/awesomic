import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createHumanBriefMessageHandler, createHumanBriefMessageRoute } from "../human-brief-message-route.ts";

const pool = {} as PgPool;
const matchingFirst = { afterFirstMessage: mock(async () => undefined) };
const withAuth = (handler: (req: Request, ctx: never) => Promise<Response>) => (req: Request) =>
  handler(req, {} as never);

describe("createHumanBriefMessageHandler", () => {
  test("is not mounted without the agent loop's stores", () => {
    expect(createHumanBriefMessageHandler({ pool, matchingFirst, withAuth })).toBeNull();
  });
});

describe("createHumanBriefMessageRoute", () => {
  test("runs the matching-first send after an accepted message, with the body's task id", async () => {
    const afterFirstMessage = mock(async () => undefined);
    const route = createHumanBriefMessageRoute({
      sendMessage: async () => new Response(null, { status: 202 }),
      matchingFirst: { afterFirstMessage },
    });
    const req = new Request("http://test/marketplace/human-tasks/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_id: "task-1", content: "hi" }),
    });
    const ctx = { userId: "user-1" } as never;
    await route(req, ctx);
    // The sender's context goes with it: a draft they held meanwhile is put on hold as them.
    expect(afterFirstMessage).toHaveBeenCalledWith(ctx, "task-1");
  });

  test("does not send when the message is refused", async () => {
    const afterFirstMessage = mock(async () => undefined);
    const route = createHumanBriefMessageRoute({
      sendMessage: async () => new Response(null, { status: 403 }),
      matchingFirst: { afterFirstMessage },
    });
    const req = new Request("http://test/marketplace/human-tasks/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_id: "task-1", content: "hi" }),
    });
    await route(req, {} as never);
    expect(afterFirstMessage).not.toHaveBeenCalled();
  });
});
