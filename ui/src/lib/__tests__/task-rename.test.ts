import { afterEach, expect, mock, test } from "bun:test";
import type { Task } from "../../stores/task-store";

const actualTasks = await import("../../api/tasks");
const updateTaskApi = mock<(...args: [string, { title?: string }]) => Promise<unknown>>();
mock.module("../../api/tasks", () => ({ ...actualTasks, updateTaskApi }));
const { useTaskStore } = await import("../../stores/task-store");
const { resetLiveAuthenticatedState } = await import("../../stores/authenticated-state-registry");
const { renameTaskTitle } = await import("../task-rename");

function task(id: string): Task {
  return {
    id,
    title: "Original",
    brief: "Logo refresh",
    status: "draft",
    createdAt: "2026-11-13T12:00:00Z",
    runId: null,
    artifactRunId: null,
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    participants: [],
  };
}
function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  resetLiveAuthenticatedState();
  useTaskStore.setState({ tasks: [], taskListMutations: {} });
  updateTaskApi.mockReset();
});

test("renaming a chat outside the loaded task page still saves its title", async () => {
  useTaskStore.setState({ tasks: [], taskListMutations: {} });
  updateTaskApi.mockResolvedValue({});
  await renameTaskTitle("older-chat", "Spring campaign");
  expect(updateTaskApi).toHaveBeenCalledWith("older-chat", { title: "Spring campaign" });
});

test("a slow save for one chat never holds up another chat's rename", async () => {
  useTaskStore.setState({ tasks: [task("one"), task("two")], taskListMutations: {} });
  const first = deferred();
  updateTaskApi.mockImplementation((id) => (id === "one" ? first.promise : Promise.resolve({})));
  const pending = renameTaskTitle("one", "First chat");
  await renameTaskTitle("two", "Other chat");
  expect(updateTaskApi.mock.calls.map(([id]) => id)).toEqual(["one", "two"]);
  first.resolve();
  await pending;
});

test("switching accounts cancels queued saves and prevents an old refusal from rolling back the new account", async () => {
  useTaskStore.setState({ tasks: [task("one")], taskListMutations: {}, taskListMutationGeneration: 0 });
  const old = deferred();
  updateTaskApi.mockImplementationOnce(() => old.promise);
  const first = renameTaskTitle("one", "Old account A").catch((error: unknown) => error);
  const queued = renameTaskTitle("one", "Old account B").catch((error: unknown) => error);
  await Promise.resolve();
  resetLiveAuthenticatedState();
  useTaskStore.setState({ tasks: [task("one")], taskListMutations: {}, taskListMutationGeneration: 0 });
  updateTaskApi.mockResolvedValue({});
  await renameTaskTitle("one", "New account");
  old.reject(new Error("Old account refusal"));
  expect(await first).toBeInstanceOf(Error);
  expect(await queued).toMatchObject({ name: "AbortError" });
  expect(updateTaskApi.mock.calls.map(([, patch]) => patch.title)).toEqual(["Old account A", "New account"]);
  expect(useTaskStore.getState().tasks[0]?.title).toBe("New account");
});
