// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TaskDetail } from "../../api/tasks";
import * as tasksModule from "../../api/tasks";
import type { ServerTask } from "../../api/types";

const detail: TaskDetail = {
  id: "task-1",
  createdBy: "user-olivia",
  teamId: "team-1",
  title: "Check the pricing copy",
  brief: "Check the pricing copy",
  role: "agent",
  status: "review",
  createdAt: "2026-10-23T01:00:00.000Z",
  updatedAt: "2026-10-23T01:00:00.000Z",
  projectId: "project-1",
  runs: [],
  assignedTo: "user-daria",
  assignee: { id: "user-daria", name: "Daria Designer", avatarUrl: null, jobTitle: "Brand designer" },
  createdByUser: { id: "user-olivia", name: "Olivia Owner", avatarUrl: null },
};

const fetchTaskDetail = mock(async (_taskId: string): Promise<TaskDetail> => detail);
const updateTaskStatusApi = mock(
  async (_taskId: string, _status: "completed" | "review"): Promise<ServerTask> => ({}) as ServerTask,
);
const toastError = mock((_message: string) => undefined);
const realTasks = { ...tasksModule };
mock.module("../../api/tasks", () => ({ ...realTasks, fetchTaskDetail, updateTaskStatusApi }));
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: { ...realSonner.toast, error: toastError, success: mock(() => undefined) },
}));

const { useAssignedTaskView } = await import("../use-assigned-task-view");
type View = NonNullable<ReturnType<typeof useAssignedTaskView>>;

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const latest: { view: View | null } = { view: null };
const listRow = {
  status: "waiting_review",
  assignee: { id: "user-daria", name: "Daria Designer", avatarUrl: null },
  createdBy: "user-olivia",
  creatorName: "Olivia Owner",
};

function Probe({ task }: { task: typeof listRow | { createdBy: string; status: string } }) {
  latest.view = useAssignedTaskView({ taskId: "task-1", task, directTaskDetail: null, viewerId: "user-daria" });
  return null;
}

async function mount(task: typeof listRow | { createdBy: string; status: string } = listRow): Promise<void> {
  await act(async () => root?.render(<Probe task={task} />));
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  latest.view = null;
  fetchTaskDetail.mockClear();
  updateTaskStatusApi.mockReset();
  toastError.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("useAssignedTaskView", () => {
  test("is null for an agent task and never reads its detail", async () => {
    await mount({ createdBy: "user-olivia", status: "completed" });
    expect(latest.view).toBeNull();
    expect(fetchTaskDetail).not.toHaveBeenCalled();
  });

  test("reads the detail for the title line and the raw status", async () => {
    await mount();
    expect(latest.view?.headline).toBe("Assigned to you · from Olivia Owner");
    expect(latest.view?.assigneeTitle).toBe("Brand designer");
    expect(latest.view?.statusLabel).toBe("Active");
    expect(latest.view?.messagePlaceholder).toBe("Message Olivia…");
  });

  test("Mark done shows Done at once and keeps it once the server agrees", async () => {
    let resolve: () => void = () => {};
    updateTaskStatusApi.mockImplementation(
      () => new Promise<ServerTask>((done) => (resolve = () => done({} as ServerTask))),
    );
    await mount();
    await act(async () => latest.view?.setDone(true));
    expect(latest.view?.statusLabel).toBe("Done");
    expect(latest.view?.statusBusy).toBe(true);
    expect(updateTaskStatusApi.mock.calls[0]).toEqual(["task-1", "completed"]);
    await act(async () => {
      resolve();
      await Promise.resolve();
    });
    expect(latest.view?.statusLabel).toBe("Done");
    expect(latest.view?.statusBusy).toBe(false);
  });

  test("a refused Reopen goes back to Done and says why", async () => {
    updateTaskStatusApi.mockImplementation(async () => ({}) as ServerTask);
    await mount();
    await act(async () => latest.view?.setDone(true));
    await act(async () => Promise.resolve());

    updateTaskStatusApi.mockImplementation(async () => {
      throw new Error("Only the people on this task can reopen it.");
    });
    await act(async () => latest.view?.setDone(false));
    await act(async () => Promise.resolve());
    expect(updateTaskStatusApi.mock.calls[1]).toEqual(["task-1", "review"]);
    expect(latest.view?.statusLabel).toBe("Done");
    expect(latest.view?.statusBusy).toBe(false);
    expect(toastError.mock.calls[0]?.[0]).toBe("Only the people on this task can reopen it.");
  });
});
