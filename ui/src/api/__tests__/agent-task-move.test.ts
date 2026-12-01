import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { agentMoveRefusal, moveAgentTask } from "../agent-task-move";

installStoragePolyfills();

const originalFetch = globalThis.fetch;
const captures: Array<{ url: string; init?: RequestInit }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: { column: "on_hold", interrupted: true } };

beforeEach(() => {
  captures.length = 0;
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({ url, init });
    return Promise.resolve({
      ok: answer.status < 400,
      status: answer.status,
      json: () => Promise.resolve(answer.body),
    } as Response);
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/**
 * The route's answer, over the wire. `POST /tasks/:taskId/agent-move` answers with the column it
 * settled in, not the one it was asked for, and the board lands the card on that one. If the
 * spelling of either field drifted, the card would silently stay where it was dropped and nothing
 * else in the app would say so.
 */
describe("moveAgentTask", () => {
  it("posts the column once and lands the card where the worker settled it", async () => {
    answer = { status: 200, body: { column: "done", interrupted: true } };

    const result = await moveAgentTask("task-1", "done");

    expect(result).toEqual({ column: "done", interrupted: true });
    expect(captures).toHaveLength(1);
    expect(captures[0]?.url).toBe("/api/tasks/task-1/agent-move");
    expect(captures[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(captures[0]?.init?.body))).toEqual({ column: "done" });
  });

  it("follows the worker when the move settled in another column than the one asked for", async () => {
    answer = { status: 200, body: { column: "active", interrupted: false } };

    // A running task cannot be parked out from under a turn: the worker keeps it in Active.
    expect(await moveAgentTask("task-1", "on_hold")).toEqual({ column: "active", interrupted: false });
  });

  it("does not retry a refused move: a retry would fight the card's snap-back", async () => {
    answer = { status: 409, body: { error: "ConflictError", code: "CONFLICT", message: "Still moving." } };

    await expect(moveAgentTask("task-1", "done")).rejects.toThrow();
    expect(captures).toHaveLength(1);
  });

  // A 200 whose body is not the answer is not a move the board can place a card by. Reading a
  // property off it would either throw inside the client's own catch or, worse, hand back the
  // column the card was dropped on and make a failed move look like a landed one.
  it("refuses a 200 whose body is not the answer, rather than guessing a column", async () => {
    for (const body of [null, [], "done", 42, {}, { column: "archived", interrupted: false }]) {
      answer = { status: 200, body };
      await expect(moveAgentTask("task-1", "done")).rejects.toThrow();
    }
    expect(captures).toHaveLength(6);
  });

  it("reads a missing interrupted flag as the agent not having been stopped", async () => {
    answer = { status: 200, body: { column: "on_hold" } };

    expect(await moveAgentTask("task-1", "on_hold")).toEqual({ column: "on_hold", interrupted: false });
  });
});

/**
 * The worker's refusals, in the customer's words. `WorkerError.toJSON()` puts the sentence in
 * `message`, so the board shows exactly what the route said about a task still moving its Memory.
 */
describe("agentMoveRefusal", () => {
  const refusal = async (status: number, body: unknown) => {
    answer = { status, body };
    try {
      await moveAgentTask("task-1", "done");
      return "no error thrown";
    } catch (error) {
      return agentMoveRefusal(error);
    }
  };

  it("reads the sentence of a transfer that has not landed yet", async () => {
    expect(
      await refusal(409, {
        error: "ConflictError",
        code: "CONFLICT",
        message: "This task is still moving your Memory. Move it once that finishes.",
        statusCode: 409,
      }),
    ).toBe("This task is still moving your Memory. Move it once that finishes.");
  });

  it("reads the sentence of a task with no agent to place", async () => {
    expect(
      await refusal(400, {
        error: "ValidationError",
        code: "VALIDATION_ERROR",
        message: "Only AI agent tasks can be moved here",
        statusCode: 400,
      }),
    ).toBe("Only AI agent tasks can be moved here");
  });

  it("reads the plan guard's sentence, so a member without a plan hears why the move was refused", async () => {
    expect(
      await refusal(403, {
        error: "PlanRequiredError",
        code: "plan_required",
        message: "Your plan is view only. Ask the team owner for a plan.",
        statusCode: 403,
      }),
    ).toBe("Your plan is view only. Ask the team owner for a plan.");
  });

  it("is not a refusal for a failure that carries no sentence of its own", async () => {
    // A 5xx is the board's own line to say, and a 422 is the Marketplace's vocabulary, not the
    // worker's: reading either here would put a stranger's words in a toast.
    expect(await refusal(500, { error: "InternalError", message: "Internal Server Error" })).toBeNull();
    expect(await refusal(422, { reason_code: "marketplace_busy", reason: "Busy" })).toBeNull();
  });
});
