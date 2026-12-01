import { describe, expect, test } from "bun:test";
import { BROWSER_TABS_CHANGED_EVENT } from "@/shared/browser-contract.ts";
import {
  BROWSER_TABS_CHANGED_EVENT_TYPE,
  buildBrowserTabsChangedEvent,
  buildProjectFileReadyEvent,
  PROJECT_FILE_READY_EVENT_TYPE,
  PROJECT_FILE_READY_MAX_PATH_LENGTH,
  PROJECT_FILE_READY_MAX_PATHS,
} from "../project-event-bus.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

describe("buildProjectFileReadyEvent", () => {
  test("builds the minimal named reconciliation hint", () => {
    const event = buildProjectFileReadyEvent({
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      paths: ["design.md", "notes/review.md", "design.md"],
    });

    expect(event).toEqual({
      type: PROJECT_FILE_READY_EVENT_TYPE,
      payload: {
        task_id: TASK_ID,
        session_id: SESSION_ID,
        paths: ["design.md", "notes/review.md"],
      },
    });
    expect(Object.keys(event?.payload ?? {}).sort()).toEqual(["paths", "session_id", "task_id"]);
  });

  test("keeps a literal percent in an already-decoded workspace path", () => {
    const event = buildProjectFileReadyEvent({
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      paths: ["notes/100%.md", "notes/a%2Fb.md"],
    });

    expect(event?.payload.paths).toEqual(["notes/100%.md", "notes/a%2Fb.md"]);
  });

  test("drops unsafe or oversized paths and caps the published path count", () => {
    const valid = Array.from({ length: PROJECT_FILE_READY_MAX_PATHS + 5 }, (_, index) => `notes/${index}.md`);
    const event = buildProjectFileReadyEvent({
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      paths: [
        "../escape.md",
        "/absolute.md",
        " notes/spaced.md",
        "notes/./not-normalized.md",
        `notes/${"x".repeat(PROJECT_FILE_READY_MAX_PATH_LENGTH)}.md`,
        ...valid,
      ],
    });

    expect(event?.payload.paths).toEqual(valid.slice(0, PROJECT_FILE_READY_MAX_PATHS));
  });

  test("returns null when no bounded normalized path remains", () => {
    expect(
      buildProjectFileReadyEvent({
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        paths: ["", "../design.md", "/design.md"],
      }),
    ).toBeNull();
  });
});

describe("buildBrowserTabsChangedEvent", () => {
  test("names the project and the tab owner, nothing about the tabs", () => {
    expect(buildBrowserTabsChangedEvent({ projectId: TASK_ID, ownerUserId: SESSION_ID })).toEqual({
      type: "browser_tabs_changed",
      payload: { project_id: TASK_ID, owner_user_id: SESSION_ID },
    });
    expect(BROWSER_TABS_CHANGED_EVENT_TYPE).toBe(BROWSER_TABS_CHANGED_EVENT);
  });
});
