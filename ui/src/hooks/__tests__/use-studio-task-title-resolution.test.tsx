/**
 * Regression coverage for the fetch-loop fix in
 * `use-studio-task-title-resolution.ts` (extracted from `App.tsx`'s
 * `StudioDocumentTitle`, which mounts once for the app's lifetime and never
 * unmounts).
 *
 * Production evidence: one client sent 284 requests to a 404 task over 40+
 * minutes because the effect depended on the whole `tasks`/`projects` arrays
 * — any unrelated store write (e.g. the 15s task-list poll) re-ran it, and a
 * genuine 404 never resolved locally so it never stopped. These tests prove
 * the two fixes: (1) a confirmed-absent task is fetched exactly once even
 * across unrelated store writes, and (2) a transient/network failure stays
 * retryable.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../api/client";
import type { Project } from "../../api/projects";
import * as projectsModule from "../../api/projects";
import type { TaskDetail } from "../../api/tasks";
import * as tasksModule from "../../api/tasks";
import { useProjectStore } from "../../stores/project-store";
import type { Task } from "../../stores/task-store";
import { useTaskStore } from "../../stores/task-store";

const fetchTaskDetail = mock(async (_taskId: string): Promise<TaskDetail> => {
  throw new Error("fetchTaskDetail not mocked for this call");
});
const getProject = mock(async (_id: string) => {
  throw new Error("getProject not mocked for this call");
});
const realTasksModule = { ...tasksModule };
const realProjectsModule = { ...projectsModule };

mock.module("../../api/tasks", () => ({ ...realTasksModule, fetchTaskDetail }));
mock.module("../../api/projects", () => ({ ...realProjectsModule, getProject }));

const { useStudioTaskTitleResolution } = await import("../use-studio-task-title-resolution");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  return container as unknown as HTMLElement;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    title: "Local task",
    brief: "Build a landing page",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    participants: [],
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    teamId: "team-1",
    name: "Test project",
    slug: "test-project",
    description: null,
    visibility: "private",
    defaultAccess: "edit",
    kind: "standard",
    status: "active",
    coverImagePath: null,
    workspaceModelEnabled: false,
    createdBy: null,
    createdByName: null,
    createdAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    updatedAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    archivedAt: null,
    currentUserRole: "owner",
    currentUserCanEdit: true,
    isFavorite: false,
    collaborators: [],
    ...overrides,
  };
}

interface ProbeProps {
  taskId: string | null;
  hasUser: boolean;
}

let lastResolved: { resolvedTask: unknown; resolvedProject: unknown } | null = null;

function Probe({ taskId, hasUser }: ProbeProps) {
  const resolution = useStudioTaskTitleResolution(taskId, hasUser);
  lastResolved = resolution;
  return <span data-testid="probe" />;
}

async function renderProbe(props: ProbeProps): Promise<void> {
  const container = setupDom();
  await act(async () => {
    mountedRoot?.render(<Probe {...props} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  void container;
}

async function updateProbe(props: ProbeProps): Promise<void> {
  await act(async () => {
    mountedRoot?.render(<Probe {...props} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

const EMPTY_STORE_STATE = { tasks: [], generatingTasks: {}, creatorFilter: "", allCreators: [] } as const;

beforeEach(() => {
  useTaskStore.setState(EMPTY_STORE_STATE);
  useProjectStore.setState({ projects: [] });
  fetchTaskDetail.mockReset();
  getProject.mockReset();
  lastResolved = null;
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useTaskStore.setState(EMPTY_STORE_STATE);
  useProjectStore.setState({ projects: [] });
});

afterAll(() => {
  mock.module("../../api/tasks", () => realTasksModule);
  mock.module("../../api/projects", () => realProjectsModule);
});

describe("useStudioTaskTitleResolution", () => {
  test("a task already in the local store resolves without any fetch", async () => {
    useTaskStore.setState({ tasks: [makeTask({ id: "aaaaaaaa-1111-4111-8111-111111111111" })] });

    await renderProbe({ taskId: "aaaaaaaa-1111-4111-8111-111111111111", hasUser: true });

    expect(fetchTaskDetail).not.toHaveBeenCalled();
    expect(lastResolved?.resolvedTask).toEqual({
      id: "aaaaaaaa-1111-4111-8111-111111111111",
      title: "Local task",
      brief: "Build a landing page",
    });
  });

  test("a confirmed-404 task is fetched exactly once, and an unrelated store write does not refetch it", async () => {
    fetchTaskDetail.mockRejectedValue(new ApiError({ status: 404, body: { message: "not found" } }));

    await renderProbe({ taskId: "bbbbbbbb-2222-4222-8222-222222222222", hasUser: true });

    expect(fetchTaskDetail).toHaveBeenCalledTimes(1);
    expect(lastResolved?.resolvedTask).toBeNull();

    // Simulate the 15s task-list poll replacing the `tasks` array reference
    // with unrelated content — this alone sustained 160+ refetches/40min in
    // production before the fix.
    await act(async () => {
      useTaskStore.setState({ tasks: [makeTask({ id: "eeeeeeee-5555-4555-8555-555555555555" })] });
      await Promise.resolve();
    });
    await updateProbe({ taskId: "bbbbbbbb-2222-4222-8222-222222222222", hasUser: true });

    expect(fetchTaskDetail).toHaveBeenCalledTimes(1);

    // A few more unrelated writes for good measure.
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        useTaskStore.setState({ tasks: [makeTask({ id: `other-task-${i}` })] });
        await Promise.resolve();
      });
      await updateProbe({ taskId: "bbbbbbbb-2222-4222-8222-222222222222", hasUser: true });
    }

    expect(fetchTaskDetail).toHaveBeenCalledTimes(1);
  });

  test("a transient/network failure stays retryable (does not get remembered like a 404)", async () => {
    fetchTaskDetail.mockRejectedValueOnce(new Error("network error"));

    await renderProbe({ taskId: "cccccccc-3333-4333-8333-333333333333", hasUser: true });

    expect(fetchTaskDetail).toHaveBeenCalledTimes(1);
    expect(lastResolved?.resolvedTask).toBeNull();

    fetchTaskDetail.mockResolvedValueOnce({
      id: "cccccccc-3333-4333-8333-333333333333",
      createdBy: null,
      teamId: null,
      title: "Recovered",
      brief: "Recovered brief",
      role: "user",
      status: "draft",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projectId: null,
      runs: [],
    });

    // Toggling `hasUser` changes a real effect dependency, forcing a retry
    // attempt for the same taskId — standing in for a legitimate later
    // dependency change (e.g. auth resolving). A 404 would ignore this via
    // the confirmed-absent guard; a transient failure must not.
    await updateProbe({ taskId: "cccccccc-3333-4333-8333-333333333333", hasUser: false });
    await updateProbe({ taskId: "cccccccc-3333-4333-8333-333333333333", hasUser: true });

    expect(fetchTaskDetail).toHaveBeenCalledTimes(2);
    expect(lastResolved?.resolvedTask).toEqual({
      id: "cccccccc-3333-4333-8333-333333333333",
      title: "Recovered",
      brief: "Recovered brief",
    });
  });

  test("resolves the project from the local store when the fetched task has a known projectId", async () => {
    useProjectStore.setState({ projects: [makeProject({ id: "project-9", name: "Nine" })] });
    fetchTaskDetail.mockResolvedValueOnce({
      id: "dddddddd-4444-4444-8444-444444444444",
      createdBy: null,
      teamId: null,
      title: "Remote task",
      brief: "Remote brief",
      role: "user",
      status: "draft",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projectId: "project-9",
      runs: [],
    });

    await renderProbe({ taskId: "dddddddd-4444-4444-8444-444444444444", hasUser: true });

    expect(getProject).not.toHaveBeenCalled();
    expect(lastResolved?.resolvedProject).toEqual({ id: "project-9", name: "Nine" });
  });

  test("no user session: never fetches a task missing from the local store", async () => {
    await renderProbe({ taskId: "bbbbbbbb-2222-4222-8222-222222222222", hasUser: false });

    expect(fetchTaskDetail).not.toHaveBeenCalled();
    expect(lastResolved?.resolvedTask).toBeNull();
  });
});
