import { describe, expect, test } from "bun:test";
import type { AgentSessionStatus } from "../../../api/agent-session";
import type { TaskConversationState } from "../../../stores/task-conversation-store";
import {
  latestConversationStatus,
  queuedFollowUpCancelled,
  startedServerQueuedPromptIds,
} from "../use-server-queued-prompts";

const state = (items: Array<Record<string, unknown>>): Pick<TaskConversationState, "tasks"> =>
  ({ tasks: { "task-1": { items } } }) as unknown as Pick<TaskConversationState, "tasks">;

describe("queuedFollowUpCancelled", () => {
  test("keeps follow-ups through every ending after which the worker still runs them", () => {
    const keeping: Array<AgentSessionStatus | null> = [
      null,
      "queued",
      "running",
      "compacting",
      "awaiting_user",
      "idle",
      "error",
    ];
    for (const status of keeping) {
      expect(queuedFollowUpCancelled(status, false)).toBe(false);
      expect(queuedFollowUpCancelled(status, true)).toBe(false);
    }
  });

  test("cancels one on an interruption only when a Stop here came after it was queued", () => {
    expect(queuedFollowUpCancelled("interrupted", true)).toBe(true);
    // Sent after the Stop: the worker runs it once the stopped turn settles.
    // A Studio update restarting the worker also writes `interrupted`, and the worker still runs them.
    expect(queuedFollowUpCancelled("interrupted", false)).toBe(false);
  });

  test("cancels them once the chat is archived", () => {
    expect(queuedFollowUpCancelled("archived", false)).toBe(true);
  });
});

describe("latestConversationStatus", () => {
  test("reads the newest lifecycle row and ignores messages after it", () => {
    expect(
      latestConversationStatus(
        state([
          { id: "a", type: "lifecycle", status: "running" },
          { id: "b", type: "lifecycle", status: "interrupted" },
          { id: "c", type: "message", role: "assistant" },
        ]),
        "task-1",
      ),
    ).toBe("interrupted");
  });

  test("knows nothing for an unknown chat or one without lifecycle rows", () => {
    expect(latestConversationStatus(state([{ id: "c", type: "message" }]), "task-1")).toBeNull();
    expect(latestConversationStatus(state([{ id: "a", type: "lifecycle", status: "idle" }]), "task-2")).toBeNull();
    expect(latestConversationStatus(state([]), undefined)).toBeNull();
  });
});

describe("startedServerQueuedPromptIds", () => {
  const prompts = [
    { id: "message-a", content: "A" },
    { id: "message-b", content: "B" },
  ];

  test("names only the follow-ups that already joined the conversation", () => {
    expect(startedServerQueuedPromptIds(state([{ id: "older" }, { id: "message-b" }]), "task-1", prompts)).toBe(
      "message-b",
    );
  });

  test("names none when nothing started, the chat is unknown, or nothing is queued", () => {
    expect(startedServerQueuedPromptIds(state([{ id: "older" }]), "task-1", prompts)).toBe("");
    expect(startedServerQueuedPromptIds(state([{ id: "message-a" }]), "task-2", prompts)).toBe("");
    expect(startedServerQueuedPromptIds(state([{ id: "message-a" }]), undefined, prompts)).toBe("");
    expect(startedServerQueuedPromptIds(state([{ id: "message-a" }]), "task-1", [])).toBe("");
  });
});
