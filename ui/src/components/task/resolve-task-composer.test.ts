import { expect, test } from "bun:test";
import { resolveTaskComposer } from "./resolve-task-composer";

test("chat v1 waits for task metadata and never shows the agent bar while loading", () => {
  expect(resolveTaskComposer({ chatV1: true, taskMetadataSettled: false, assigned: false })).toBe("waiting");
  expect(resolveTaskComposer({ chatV1: true, taskMetadataSettled: false, assigned: true })).toBe("waiting");
});

test("chat v1 picks from loaded data: a person's task gets the chat composer, an agent task the agent bar", () => {
  expect(resolveTaskComposer({ chatV1: true, taskMetadataSettled: true, assigned: true })).toBe("chat");
  expect(resolveTaskComposer({ chatV1: true, taskMetadataSettled: true, assigned: false })).toBe("agent");
});

test("flag off keeps main's choice, loading included", () => {
  for (const taskMetadataSettled of [false, true]) {
    expect(resolveTaskComposer({ chatV1: false, taskMetadataSettled, assigned: true })).toBe("assigned");
    expect(resolveTaskComposer({ chatV1: false, taskMetadataSettled, assigned: false })).toBe("agent");
  }
});

test("chat v1 falls back to the agent bar when the lookup settled without task metadata", () => {
  // A failed (non-404) fetch settles with no metadata: never a skeleton forever.
  expect(resolveTaskComposer({ chatV1: true, taskMetadataSettled: true, assigned: false })).toBe("agent");
});
