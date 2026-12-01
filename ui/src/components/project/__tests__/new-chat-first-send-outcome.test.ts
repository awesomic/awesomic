import { beforeEach, describe, expect, mock, test } from "bun:test";

const recorded: number[] = [];
mock.module("../../../lib/docs-attribution", () => ({
  recordFirstGenerationFromDocsAttribution: async () => {
    recorded.push(1);
  },
}));

const { useTaskStore } = await import("../../../stores/task-store");
const { firstSendNavigationState, postsProjectMessage, settleFirstSend } = await import(
  "../new-chat-first-send-outcome"
);
const { readInstantReadSubmissionState } = await import("../../../lib/instant-read-boot");

const updates: Array<[string, unknown]> = [];
let fetches = 0;

beforeEach(() => {
  recorded.length = 0;
  updates.length = 0;
  fetches = 0;
  useTaskStore.setState({
    updateTask: (id: string, patch: unknown) => void updates.push([id, patch]),
    fetchTasks: async () => {
      fetches += 1;
    },
  } as never);
});

describe("a new task's first send", () => {
  test("a send that ran records the docs-link first generation and leaves the row alone", () => {
    settleFirstSend("task-1", false);
    expect(recorded).toEqual([1]);
    expect(updates).toEqual([]);
    expect(fetches).toBe(0);
  });

  // Listing again from `/new` would raise a "New activity" toast for the task about to open.
  test("a held send marks the row held at once, without listing again, and records no generation", () => {
    settleFirstSend("task-1", true);
    expect(updates).toEqual([["task-1", { holdReason: "billing" }]]);
    expect(fetches).toBe(0);
    expect(recorded).toEqual([]);
  });

  test("only a turn that started opens on the instant read", () => {
    expect(readInstantReadSubmissionState(firstSendNavigationState("session-1", false))).toBe("session-1");
    expect(firstSendNavigationState("session-1", true)).toBeUndefined();
    expect(firstSendNavigationState(null, false)).toBeUndefined();
  });

  // `messages.create` is not one of a Free member's view-only writes: posting would toast an error.
  test("a Free member's held task is not posted to the project chat", () => {
    expect(postsProjectMessage({ held: true, freeMember: true })).toBe(false);
    expect(postsProjectMessage({ held: true, freeMember: false })).toBe(true);
    expect(postsProjectMessage({ held: false, freeMember: false })).toBe(true);
  });
});
