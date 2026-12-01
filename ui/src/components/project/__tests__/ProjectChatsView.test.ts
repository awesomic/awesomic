import { describe, expect, test } from "bun:test";
import type { Task } from "../../../stores/task-store";
import { padMockChats } from "../project-chat-mocks";

function task(id: string): Task {
  return {
    id,
    title: `Task ${id}`,
    brief: `Brief ${id}`,
    role: "auto",
    runId: `${id}-run`,
    artifactRunId: `${id}-run`,
    status: "completed",
    createdAt: "2026-05-18T00:00:00.000Z",
    lastActivityAt: "2026-05-18T00:00:00.000Z",
    artifactPhase: null,
    commentRunId: null,
    creatorName: "Real User",
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: "project-1",
  };
}

describe("padMockChats", () => {
  test("does not inject mock chats outside dev mode", () => {
    expect(padMockChats([], { dev: false })).toEqual([]);
    expect(padMockChats([task("real-1")], { dev: false })).toHaveLength(1);
  });

  test("pads sparse chat lists in dev mode only", () => {
    const padded = padMockChats([task("real-1")], { dev: true });

    expect(padded).toHaveLength(31);
    expect(padded[0]?.id).toBe("real-1");
    expect(padded[1]?.id).toBe("mock-chat-1");
  });
});
