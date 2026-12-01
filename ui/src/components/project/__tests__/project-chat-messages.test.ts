import { describe, expect, test } from "bun:test";
import type { ProjectMessage } from "@/api/projects";
import { getVisibleProjectMessages } from "../project-chat-messages";

function message(id: string, taskId: string | null): ProjectMessage {
  return {
    id,
    projectId: "project-1",
    authorId: "user-1",
    body: id,
    taskId,
    parentMessageId: null,
    metadata: {},
    createdAt: "2026-04-25T17:00:00.000Z",
    updatedAt: "2026-04-25T17:00:00.000Z",
  };
}

describe("getVisibleProjectMessages", () => {
  test("project chat shows task-backed generation messages", () => {
    const messages = [message("project-note", null), message("generation-thread", "task-1")];
    expect(getVisibleProjectMessages(messages, null).map((m) => m.id)).toEqual(["project-note", "generation-thread"]);
  });

  test("task chat narrows to the selected generation thread", () => {
    const messages = [message("project-note", null), message("generation-thread", "task-1")];
    expect(getVisibleProjectMessages(messages, "task-1").map((m) => m.id)).toEqual(["generation-thread"]);
  });
});
