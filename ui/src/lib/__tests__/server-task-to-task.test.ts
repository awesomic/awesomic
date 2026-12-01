import { describe, expect, test } from "bun:test";
import * as serverPreviewCaps from "../../../../worker-engine/src/lib/task-list-preview.ts";
import type { ServerTask } from "../../api/types";
import {
  serverTaskToTask,
  TASK_BRIEF_PREVIEW_MAX_CHARS,
  TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS,
} from "../server-task-to-task";

const PROJECT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const USER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function serverTask(overrides: Partial<ServerTask>): ServerTask {
  return {
    id: "task-1",
    title: null,
    brief: "",
    status: "completed",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  } as ServerTask;
}

describe("serverTaskToTask", () => {
  test("reads mention tokens in row text as plain @name", () => {
    const task = serverTaskToTask(
      serverTask({
        title: `Review [@Dev Website](/projects/${PROJECT_ID})`,
        brief: `check project [@Dev Website](/projects/${PROJECT_ID})`,
        lastMessage: `cc [@Ann](/u/${USER_ID}) please`,
      }),
    );

    expect(task.title).toBe("Review @Dev Website");
    expect(task.brief).toBe("check project @Dev Website");
    expect(task.lastMessage).toBe("cc @Ann please");
  });

  // The server caps the brief at 500 and the latest line at 200 characters, which can cut a token in half.
  test("reads a token the preview cap cut off as plain @name", () => {
    const cutBrief = "see [@Coachella Fest";
    const cutLine = `cc [@Ann](/u/${USER_ID}) and project [@Coachella Festival Guide Deck](/projects/0e7c`;
    const pad = (text: string, cap: number) => `${"x".repeat(cap - text.length)}${text}`;
    const task = serverTaskToTask(
      serverTask({
        brief: pad(cutBrief, TASK_BRIEF_PREVIEW_MAX_CHARS),
        lastMessage: pad(cutLine, TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS),
      }),
    );

    expect(task.brief).toEndWith("see @Coachella Fest");
    expect(task.brief).not.toContain("[@");
    expect(task.lastMessage).toEndWith("cc @Ann and project @Coachella Festival Guide Deck");
    expect(task.lastMessage).not.toContain("[@");
  });

  test("keeps a literal trailing [@name] in text shorter than the cap", () => {
    const task = serverTaskToTask(serverTask({ brief: "ping [@ops]", lastMessage: "ping [@ops]" }));

    expect(task.brief).toBe("ping [@ops]");
    expect(task.lastMessage).toBe("ping [@ops]");
  });

  test("each field is judged against its own cap", () => {
    // 200 characters is the latest line's cap but well under the brief's.
    const text = `${"x".repeat(TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS - 5)}[@Ann`;
    const task = serverTaskToTask(serverTask({ brief: text, lastMessage: text }));

    expect(task.brief).toBe(text);
    expect(task.lastMessage).toEndWith("x@Ann");
  });

  test("mirrors the server's preview caps", () => {
    expect(TASK_BRIEF_PREVIEW_MAX_CHARS).toBe(serverPreviewCaps.TASK_BRIEF_PREVIEW_MAX_CHARS);
    expect(TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS).toBe(serverPreviewCaps.TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS);
  });

  test("keeps absent row text absent", () => {
    const task = serverTaskToTask(serverTask({ title: null, lastMessage: null }));
    expect(task.title).toBeNull();
    expect(task.lastMessage).toBeNull();
  });
});
