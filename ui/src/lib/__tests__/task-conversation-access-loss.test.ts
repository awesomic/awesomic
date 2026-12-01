import { describe, expect, mock, test } from "bun:test";
import { reportTaskConversationAccessLoss, runTaskConversationMutation } from "../task-conversation-access-loss";

describe("task conversation access-loss mutations", () => {
  test("reports the exact mutation error to the shared task access owner", () => {
    const error = new Error("hidden");
    const handler = mock(() => true);

    expect(reportTaskConversationAccessLoss(error, handler)).toBe(true);
    expect(handler).toHaveBeenCalledWith(error);
  });

  test("reports a rejected mutation and preserves the original rejection for local UX", async () => {
    const error = new Error("unavailable");
    const handler = mock(() => false);

    await expect(runTaskConversationMutation(() => Promise.reject(error), handler)).rejects.toBe(error);
    expect(handler).toHaveBeenCalledWith(error);
  });

  test("does not invoke the access owner for a successful mutation", async () => {
    const handler = mock(() => false);

    await expect(runTaskConversationMutation(() => Promise.resolve("ok"), handler)).resolves.toBe("ok");
    expect(handler).not.toHaveBeenCalled();
  });
});
