/**
 * Tests for `withOptimisticAccept` — the helper that encapsulates the
 * optimistic-flip-to-accepted / await / rollback-on-error dance from
 * AGENTS.md § Conditional gotchas (originally introduced inline in c9e20b3).
 *
 * Rationale: the pattern is subtle enough that inline duplication on a
 * second caller (PromptBar, retry button) is a bug waiting to happen —
 * forgetting the rollback leaves the UI stuck in "accepted" after a
 * failed `POST /agent`. Encapsulating it in a helper removes the
 * opportunity to forget.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { Task } from "../task-store";
import { useTaskStore, withOptimisticAccept } from "../task-store";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: null,
    brief: "Build a landing page",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: new Date().toISOString(),
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    ...overrides,
  };
}

function resetStore(tasks: Task[] = []): void {
  useTaskStore.setState({ tasks, generatingTasks: {}, creatorFilter: "", allCreators: [] });
}

describe("withOptimisticAccept", () => {
  beforeEach(() => resetStore());

  test("flips status to 'accepted' synchronously, before fn runs", async () => {
    resetStore([makeTask({ id: "t1", status: "draft" })]);

    let statusDuringFn: Task["status"] | undefined;
    await withOptimisticAccept("t1", async () => {
      // fn runs after the synchronous flip — read current status here
      statusDuringFn = useTaskStore.getState().tasks.find((t) => t.id === "t1")?.status;
      return "ok";
    });

    expect(statusDuringFn).toBe("accepted");
  });

  test("returns fn's resolved value and leaves 'accepted' on success (no revert)", async () => {
    resetStore([makeTask({ id: "t1", status: "draft" })]);

    const result = await withOptimisticAccept("t1", async () => "done");

    expect(result).toBe("done");
    expect(useTaskStore.getState().tasks.find((t) => t.id === "t1")?.status).toBe("accepted");
  });

  test("reverts status to prev and rethrows when fn rejects", async () => {
    resetStore([makeTask({ id: "t1", status: "draft" })]);

    const boom = new Error("POST /agent failed");
    await expect(
      withOptimisticAccept("t1", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(useTaskStore.getState().tasks.find((t) => t.id === "t1")?.status).toBe("draft");
  });

  test("reverts to whatever the prior status was — not hardcoded 'draft'", async () => {
    // e.g. a retry from "failed" should roll back to "failed", not "draft".
    resetStore([makeTask({ id: "t1", status: "failed" })]);

    await expect(
      withOptimisticAccept("t1", async () => {
        throw new Error("nope");
      }),
    ).rejects.toBeDefined();

    expect(useTaskStore.getState().tasks.find((t) => t.id === "t1")?.status).toBe("failed");
  });

  test("does not crash when the task does not exist (prev is undefined)", async () => {
    // updateTask is a no-op on unknown ids; helper should still return fn's value
    // on success and rethrow on failure without touching the store's tasks list.
    resetStore([]);

    const result = await withOptimisticAccept("missing", async () => "ok");
    expect(result).toBe("ok");
    expect(useTaskStore.getState().tasks).toEqual([]);

    await expect(
      withOptimisticAccept("missing", async () => {
        throw new Error("fail");
      }),
    ).rejects.toBeDefined();
    expect(useTaskStore.getState().tasks).toEqual([]);
  });
});
