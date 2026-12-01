import { describe, expect, test } from "bun:test";
import { createMemoryTransferHandler } from "./memory-transfer.ts";

const context = {
  userId: "11111111-1111-4111-8111-111111111111",
  teamId: "22222222-2222-4222-8222-222222222222",
} as never;

function request() {
  return new Request("https://studio.example/memory/transfer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "bounded external source", include_projects: false }),
  });
}

describe("memory transfer submission", () => {
  test("reports queue unavailability without admission or persistence", async () => {
    let touched = false;
    const response = await createMemoryTransferHandler(
      {
        query: async () => {
          touched = true;
        },
      } as never,
      undefined,
      async () => {
        touched = true;
        throw new Error("must not admit");
      },
    )(request(), context);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "transfer_queue_unavailable" });
    expect(touched).toBe(false);
  });

  test("rejects a user without a server-owned team before admission or persistence", async () => {
    let touched = false;
    const response = await createMemoryTransferHandler(
      {
        query: async () => {
          touched = true;
        },
        connect: async () => {
          touched = true;
          throw new Error("must not connect");
        },
      } as never,
      {
        enqueueAgentTurn: async () => {
          touched = true;
        },
      },
      async () => {
        touched = true;
        throw new Error("must not admit");
      },
    )(request(), { userId: "11111111-1111-4111-8111-111111111111", teamId: null } as never);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "transfer_action_unauthorized" });
    expect(touched).toBe(false);
  });

  test("admits the route before any durable creation or enqueue", async () => {
    let queried = false;
    let queued = false;
    const handler = createMemoryTransferHandler(
      {
        query: async () => {
          queried = true;
          return { rows: [] };
        },
        connect: async () => {
          queried = true;
          throw new Error("must not connect");
        },
      } as never,
      {
        enqueueAgentTurn: async () => {
          queued = true;
        },
      },
      async () => {
        throw new Error("route_denied_private_detail");
      },
    );
    const response = await handler(request(), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "transfer_route_unavailable" });
    expect(queried).toBe(false);
    expect(queued).toBe(false);
  });
});
