import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Project } from "../../api/projects";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import type { Task } from "../task-store";

const originalCrypto = globalThis.crypto;
const originalFetch = globalThis.fetch;

installStoragePolyfills();

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? "00000000-0000-0000-0000-000000000001",
    teamId: overrides.teamId ?? "00000000-0000-0000-0000-000000000002",
    name: overrides.name ?? "Test",
    slug: overrides.slug ?? "test",
    description: overrides.description ?? null,
    visibility: overrides.visibility ?? "team",
    defaultAccess: overrides.defaultAccess ?? "edit",
    kind: overrides.kind ?? "standard",
    status: overrides.status ?? "active",
    coverImagePath: overrides.coverImagePath ?? null,
    workspaceModelEnabled: overrides.workspaceModelEnabled ?? false,
    createdBy: overrides.createdBy ?? "00000000-0000-0000-0000-000000000003",
    createdByName: overrides.createdByName ?? "Creator",
    createdAt: overrides.createdAt ?? "2026-04-27T10:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-04-27T10:00:00Z",
    archivedAt: overrides.archivedAt ?? null,
    currentUserRole: overrides.currentUserRole ?? "owner",
    currentUserCanEdit: overrides.currentUserCanEdit ?? true,
    isFavorite: overrides.isFavorite ?? false,
    collaborators: overrides.collaborators ?? [],
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? "task-1",
    title: overrides.title ?? "Chat",
    brief: overrides.brief ?? "Build a landing page",
    runId: overrides.runId ?? null,
    artifactRunId: overrides.artifactRunId ?? null,
    status: overrides.status ?? "completed",
    createdAt: overrides.createdAt ?? "2026-04-27T10:00:00Z",
    artifactPhase: overrides.artifactPhase ?? null,
    commentRunId: overrides.commentRunId ?? null,
    creatorName: overrides.creatorName ?? null,
    createdBy: overrides.createdBy ?? null,
    hasVariations: overrides.hasVariations ?? false,
    hasMultiPage: overrides.hasMultiPage ?? false,
    latestRunParentId: overrides.latestRunParentId ?? null,
    projectId: overrides.projectId ?? null,
    participants: overrides.participants ?? [],
  };
}

const { useProjectFavoritesStore } = await import("../project-favorites-store");
const { useProjectStore } = await import("../project-store");
const { useSidebarNavigationStore } = await import("../sidebar-navigation-store");
const { useTaskStore } = await import("../task-store");
const { STORAGE_KEYS } = await import("../../lib/storage-keys");

async function flushRequestStart(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function installCryptoWithoutRandomUuid() {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues(bytes: Uint8Array) {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = i;
        return bytes;
      },
    },
    writable: true,
  });
}

beforeEach(() => {
  installStoragePolyfills();
  useProjectStore.setState({
    projects: [],
    activeProjectId: null,
    isLoading: false,
    hasFetched: false,
    error: null,
    projectListMutationGeneration: 0,
    projectListMutations: {},
    activeProjectSelectionGeneration: 0,
  });
  useTaskStore.setState({
    tasks: [],
    generatingTasks: {},
    taskListMutationGeneration: 0,
    taskListMutations: {},
  });
  useProjectFavoritesStore.getState().reset();
});

afterEach(() => {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: originalCrypto,
    writable: true,
  });
  installStoragePolyfills();
  globalThis.fetch = originalFetch;
  useProjectStore.setState({
    projects: [],
    activeProjectId: null,
    isLoading: false,
    hasFetched: false,
    error: null,
    projectListMutationGeneration: 0,
    projectListMutations: {},
    activeProjectSelectionGeneration: 0,
  });
  useTaskStore.setState({
    tasks: [],
    generatingTasks: {},
    taskListMutationGeneration: 0,
    taskListMutations: {},
  });
  useProjectFavoritesStore.getState().reset();
});

describe("project-store", () => {
  test("rehydrates projects and keeps the cached list visible during refresh", async () => {
    const cachedProject = makeProject({ name: "Cached" });
    globalThis.localStorage.setItem(
      STORAGE_KEYS.projects,
      JSON.stringify({ state: { projects: [cachedProject] }, version: 1 }),
    );
    await useProjectStore.persist.rehydrate();
    expect(useProjectStore.getState().projects).toEqual([cachedProject]);

    let resolveFetch!: (response: Response) => void;
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;

    const refresh = useProjectStore.getState().fetchProjects();

    expect(useProjectStore.getState().isLoading).toBe(false);
    expect(useProjectStore.getState().projects).toEqual([cachedProject]);
    await flushRequestStart();
    resolveFetch(
      new Response(JSON.stringify({ projects: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await refresh;
    expect(useProjectStore.getState().hasFetched).toBe(true);
  });

  test("coalesces concurrent warm-cache refreshes into one request", async () => {
    const cachedProject = makeProject({ name: "Cached" });
    const freshProject = makeProject({ name: "Fresh" });
    useProjectStore.setState({ projects: [cachedProject], hasFetched: true });

    let resolveFetch!: (response: Response) => void;
    const fetchMock = mock(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = useProjectStore.getState().fetchProjects();
    const second = useProjectStore.getState().fetchProjects();

    expect(second).toBe(first);
    await flushRequestStart();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(
      new Response(JSON.stringify({ projects: [freshProject] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await Promise.all([first, second]);

    expect(useProjectStore.getState().projects).toEqual([freshProject]);
    expect(useProjectStore.getState().isLoading).toBe(false);
    expect(useProjectStore.getState().hasFetched).toBe(true);
  });

  test("does not let an older identity response overwrite a newer project list", async () => {
    const staleProject = makeProject({ name: "Stale" });
    const freshProject = makeProject({ id: "00000000-0000-0000-0000-000000000999", name: "Fresh" });
    const responses: Array<(response: Response) => void> = [];
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    ) as unknown as typeof fetch;
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "older-token");

    const older = useProjectStore.getState().fetchProjects();
    await flushRequestStart();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "newer-token");
    const newer = useProjectStore.getState().fetchProjects();
    await flushRequestStart();

    responses[1]?.(
      new Response(JSON.stringify({ projects: [freshProject] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await newer;
    responses[0]?.(
      new Response(JSON.stringify({ projects: [staleProject] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await older;

    expect(useProjectStore.getState().projects).toEqual([freshProject]);
  });

  test("does not restore account A projects after the cached principal switches to account B", async () => {
    const staleProject = makeProject({ name: "Account A" });
    const accountBProject = makeProject({ id: "00000000-0000-0000-0000-000000000999", name: "Account B" });
    let resolveAccountA!: (response: Response) => void;
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          resolveAccountA = resolve;
        }),
    ) as unknown as typeof fetch;
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "shared-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ id: "account-a" }));

    const accountAFetch = useProjectStore.getState().fetchProjects();
    await flushRequestStart();
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ id: "account-b" }));
    useProjectStore.setState({ projects: [accountBProject], isLoading: false, hasFetched: true });
    resolveAccountA(
      new Response(JSON.stringify({ projects: [staleProject] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await accountAFetch;

    expect(useProjectStore.getState().projects).toEqual([accountBProject]);
  });

  test("drops an incompatible persisted project cache", async () => {
    const cachedProject = makeProject({ name: "Old cache" });
    useProjectStore.setState({ projects: [cachedProject] });
    globalThis.localStorage.setItem(
      STORAGE_KEYS.projects,
      JSON.stringify({ state: { projects: [cachedProject] }, version: 0 }),
    );

    await useProjectStore.persist.rehydrate();

    expect(useProjectStore.getState().projects).toEqual([]);
  });

  test.each([
    ["non-array projects", { projects: "oops" }],
    ["a null project", { projects: [null] }],
    ["a project without load-bearing fields", { projects: [{}] }],
    ["a project with a non-string name", { projects: [{ ...makeProject(), name: 42 }] }],
  ] as const)("drops a valid-version cache with %s without throwing", async (_case, state) => {
    useProjectStore.setState({ projects: [makeProject({ name: "Warm cache" })] });
    globalThis.localStorage.setItem(STORAGE_KEYS.projects, JSON.stringify({ state, version: 1 }));

    await useProjectStore.persist.rehydrate();

    expect(useProjectStore.getState().projects).toEqual([]);
  });

  test("creates projects when crypto.randomUUID is unavailable", async () => {
    installCryptoWithoutRandomUuid();
    let resolveFetch!: () => void;
    let capturedBody: BodyInit | null | undefined;
    const createdProject = makeProject({ id: "00000000-0000-0000-0000-000000000123", name: "Test" });
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      capturedBody = init?.body;
      return new Promise<Response>((resolve) => {
        resolveFetch = () =>
          resolve({
            ok: true,
            status: 201,
            json: () => Promise.resolve({ project: createdProject }),
          } as unknown as Response);
      });
    }) as unknown as typeof fetch;

    const pending = useProjectStore.getState().createProject({ name: "Test" });

    expect(useProjectStore.getState().projects[0]?.id).toBe("pending-00010203-0405-4607-8809-0a0b0c0d0e0f");
    await Promise.resolve();
    expect(JSON.parse(String(capturedBody))).toEqual({ name: "Test" });

    resolveFetch();
    const created = await pending;

    expect(created.id).toBe("00000000-0000-0000-0000-000000000123");
    expect(useProjectStore.getState().activeProjectId).toBe("00000000-0000-0000-0000-000000000123");
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual([
      "00000000-0000-0000-0000-000000000123",
    ]);
  });

  test("keeps a completed favorite when an older project fetch resolves later", async () => {
    const project = makeProject({ isFavorite: false });
    let resolveProjectList!: () => void;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      if (url.endsWith("/projects") && (!init?.method || init.method === "GET")) {
        return new Promise<Response>((resolve) => {
          resolveProjectList = () =>
            resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ projects: [{ ...project, is_favorite: false }] }),
            } as unknown as Response);
        });
      }
      if (url.endsWith(`/projects/${project.id}/favorite`) && init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ project_id: project.id, is_favorite: true }),
        } as unknown as Response);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
    }) as unknown as typeof fetch;

    const pendingProjectList = useProjectStore.getState().fetchProjects();
    await flushRequestStart();
    await useProjectFavoritesStore.getState().toggleFavorite(project.id);
    expect(useProjectFavoritesStore.getState().favoriteProjectIds).toEqual([project.id]);

    resolveProjectList();
    await pendingProjectList;
    await Promise.resolve();

    expect(useProjectStore.getState().projects[0]?.isFavorite).toBe(false);
    expect(useProjectFavoritesStore.getState().favoriteProjectIds).toEqual([project.id]);
  });

  test("keeps create, rename, and delete mutations that finish during an older project fetch", async () => {
    const renamedProject = makeProject({ id: "project-rename", name: "Before rename" });
    const deletedProject = makeProject({ id: "project-delete", name: "Delete me" });
    const createdProject = makeProject({ id: "project-created", name: "Created during refresh" });
    const updatedProject = { ...renamedProject, name: "After rename" };
    useProjectStore.setState({ projects: [renamedProject, deletedProject] });

    let resolveProjectList!: () => void;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.endsWith("/projects") && method === "GET") {
        return new Promise<Response>((resolve) => {
          resolveProjectList = () =>
            resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ projects: [renamedProject, deletedProject] }),
            } as unknown as Response);
        });
      }
      if (url.endsWith("/projects") && method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () => Promise.resolve({ project: createdProject }),
        } as unknown as Response);
      }
      if (url.endsWith(`/projects/${renamedProject.id}`) && method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ project: updatedProject }),
        } as unknown as Response);
      }
      if (url.endsWith(`/projects/${deletedProject.id}`) && method === "DELETE") {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as unknown as typeof fetch;

    const staleProjectList = useProjectStore.getState().fetchProjects();
    await flushRequestStart();
    await Promise.all([
      useProjectStore.getState().createProject({ name: createdProject.name }),
      useProjectStore.getState().updateProject(renamedProject.id, { name: updatedProject.name }),
      useProjectStore.getState().deleteProject(deletedProject.id),
    ]);

    resolveProjectList();
    await staleProjectList;

    expect(useProjectStore.getState().projects.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: createdProject.id, name: createdProject.name },
      { id: renamedProject.id, name: updatedProject.name },
    ]);
  });

  test("keeps create, rename, and delete when their mutations finish before project fetch starts", async () => {
    const renamedProject = makeProject({ id: "project-rename", name: "Before rename" });
    const deletedProject = makeProject({ id: "project-delete", name: "Delete me" });
    const createdProject = makeProject({ id: "project-created", name: "Created before refresh" });
    const updatedProject = { ...renamedProject, name: "After rename", updatedAt: "2026-04-27T11:00:00Z" };
    useProjectStore.setState({ projects: [renamedProject, deletedProject] });

    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.endsWith("/projects") && method === "GET") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ projects: [renamedProject, deletedProject] }),
        } as unknown as Response);
      }
      if (url.endsWith("/projects") && method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () => Promise.resolve({ project: createdProject }),
        } as unknown as Response);
      }
      if (url.endsWith(`/projects/${renamedProject.id}`) && method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ project: updatedProject }),
        } as unknown as Response);
      }
      if (url.endsWith(`/projects/${deletedProject.id}`) && method === "DELETE") {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as unknown as typeof fetch;

    await Promise.all([
      useProjectStore.getState().createProject({ name: createdProject.name }),
      useProjectStore.getState().updateProject(renamedProject.id, { name: updatedProject.name }),
      useProjectStore.getState().deleteProject(deletedProject.id),
    ]);
    await useProjectStore.getState().fetchProjects();

    expect(useProjectStore.getState().projects.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: createdProject.id, name: createdProject.name },
      { id: renamedProject.id, name: updatedProject.name },
    ]);
  });

  test("rolls back both optimistic names when the older update fails before the newer update", async () => {
    const project = makeProject({ id: "project-rename", name: "Original" });
    useProjectStore.setState({ projects: [project] });
    const responses: Array<(response: Response) => void> = [];
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    ) as unknown as typeof fetch;

    const older = useProjectStore.getState().updateProject(project.id, { name: "Rename A" });
    await flushRequestStart();
    const newer = useProjectStore.getState().updateProject(project.id, { name: "Rename B" });
    await flushRequestStart();

    responses[0]?.(
      new Response(JSON.stringify({ error: "A rejected" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(older).rejects.toThrow();
    expect(useProjectStore.getState().projects[0]?.name).toBe("Rename B");

    responses[1]?.(
      new Response(JSON.stringify({ error: "B rejected" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(newer).rejects.toThrow();

    expect(useProjectStore.getState().projects[0]?.name).toBe("Original");
    expect(useProjectStore.getState().projectListMutations[project.id]).toBeUndefined();
    expect(useProjectStore.getState().projectUpdateChains[project.id]).toBeUndefined();
  });

  test("restores an older committed update when the newer update fails", async () => {
    const project = makeProject({ id: "project-rename", name: "Original" });
    const committedA = { ...project, name: "Rename A", updatedAt: "2026-04-27T11:00:00Z" };
    useProjectStore.setState({ projects: [project] });
    const responses: Array<(response: Response) => void> = [];
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    ) as unknown as typeof fetch;

    const older = useProjectStore.getState().updateProject(project.id, { name: "Rename A" });
    await flushRequestStart();
    const newer = useProjectStore.getState().updateProject(project.id, { name: "Rename B" });
    await flushRequestStart();
    responses[0]?.(
      new Response(JSON.stringify({ project: committedA }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await older;
    expect(useProjectStore.getState().projects[0]?.name).toBe("Rename B");

    responses[1]?.(
      new Response(JSON.stringify({ error: "B rejected" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(newer).rejects.toThrow();

    expect(useProjectStore.getState().projects[0]?.name).toBe("Rename A");
    expect(useProjectStore.getState().projectListMutations[project.id]).toMatchObject({
      kind: "upsert",
      phase: "committed",
      project: committedA,
    });
    expect(useProjectStore.getState().projectUpdateChains[project.id]).toBeUndefined();
  });

  test("keeps the newer committed update when the older request fails later", async () => {
    const project = makeProject({ id: "project-rename", name: "Original" });
    const committedB = { ...project, name: "Rename B", updatedAt: "2026-04-27T12:00:00Z" };
    useProjectStore.setState({ projects: [project] });
    const responses: Array<(response: Response) => void> = [];
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          responses.push(resolve);
        }),
    ) as unknown as typeof fetch;

    const older = useProjectStore.getState().updateProject(project.id, { name: "Rename A" });
    await flushRequestStart();
    const newer = useProjectStore.getState().updateProject(project.id, { name: "Rename B" });
    await flushRequestStart();
    responses[1]?.(
      new Response(JSON.stringify({ project: committedB }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await newer;
    responses[0]?.(
      new Response(JSON.stringify({ error: "A rejected" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(older).rejects.toThrow();

    expect(useProjectStore.getState().projects[0]?.name).toBe("Rename B");
    expect(useProjectStore.getState().projectListMutations[project.id]).toMatchObject({
      kind: "upsert",
      phase: "committed",
      project: committedB,
    });
    expect(useProjectStore.getState().projectUpdateChains[project.id]).toBeUndefined();
  });

  test("a failed delete restores only its row and does not replace concurrent mutations or active selection", async () => {
    const deletedProject = makeProject({ id: "project-delete", name: "Delete me" });
    const otherProject = makeProject({ id: "project-other", name: "Before rename" });
    const updatedOtherProject = {
      ...otherProject,
      name: "After rename",
      updatedAt: "2026-04-27T11:00:00Z",
    };
    const createdProject = makeProject({ id: "project-created", name: "Created concurrently" });
    useProjectStore.setState({ projects: [deletedProject, otherProject], activeProjectId: deletedProject.id });

    let rejectDelete!: () => void;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.endsWith(`/projects/${deletedProject.id}`) && method === "DELETE") {
        return new Promise<Response>((resolve) => {
          rejectDelete = () =>
            resolve({
              ok: false,
              status: 400,
              json: () => Promise.resolve({ error: "delete rejected" }),
            } as unknown as Response);
        });
      }
      if (url.endsWith("/projects") && method === "POST") {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () => Promise.resolve({ project: createdProject }),
        } as unknown as Response);
      }
      if (url.endsWith(`/projects/${otherProject.id}`) && method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ project: updatedOtherProject }),
        } as unknown as Response);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as unknown as typeof fetch;

    const failedDelete = useProjectStore.getState().deleteProject(deletedProject.id);
    await flushRequestStart();
    await Promise.all([
      useProjectStore.getState().createProject({ name: createdProject.name }),
      useProjectStore.getState().updateProject(otherProject.id, { name: updatedOtherProject.name }),
    ]);
    useProjectStore.getState().setActiveProjectId(createdProject.id);
    rejectDelete();

    await expect(failedDelete).rejects.toThrow();
    expect(useProjectStore.getState().projects.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: deletedProject.id, name: deletedProject.name },
      { id: createdProject.id, name: createdProject.name },
      { id: otherProject.id, name: updatedOtherProject.name },
    ]);
    expect(useProjectStore.getState().activeProjectId).toBe(createdProject.id);
    expect(useProjectStore.getState().projectListMutations[deletedProject.id]).toBeUndefined();
    expect(useProjectStore.getState().projectListMutations[createdProject.id]?.kind).toBe("upsert");
    expect(useProjectStore.getState().projectListMutations[otherProject.id]?.kind).toBe("upsert");
  });

  test("a failed delete restores its active id only when no newer selection replaced it", async () => {
    const project = makeProject({ id: "project-delete", name: "Delete me" });
    useProjectStore.setState({ projects: [project], activeProjectId: project.id });
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: "delete rejected" }),
      } as unknown as Response),
    ) as unknown as typeof fetch;

    await expect(useProjectStore.getState().deleteProject(project.id)).rejects.toThrow();

    expect(useProjectStore.getState().projects).toEqual([project]);
    expect(useProjectStore.getState().activeProjectId).toBe(project.id);
  });

  test("removes the deleted project's chats from the shared task cache", async () => {
    const project = makeProject();
    const deletedTask = makeTask({ id: "task-deleted-project", projectId: project.id });
    const survivingTask = makeTask({ id: "task-other-project", projectId: "other-project" });
    const inboxTask = makeTask({ id: "task-inbox", projectId: null });
    useProjectStore.setState({ projects: [project] });
    useTaskStore.setState({
      tasks: [deletedTask, survivingTask, inboxTask],
      generatingTasks: { [deletedTask.id]: true, [survivingTask.id]: true },
    });
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      expect(url).toContain(`/projects/${project.id}`);
      expect(init?.method).toBe("DELETE");
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof fetch;

    await useProjectStore.getState().deleteProject(project.id);

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual([survivingTask.id, inboxTask.id]);
    expect(useTaskStore.getState().generatingTasks).toEqual({ [survivingTask.id]: true });
  });

  test("removes the deleted project from the sidebar navigation cache", async () => {
    const deleted = makeProject({ id: "project-deleted", name: "Deleted project" });
    const surviving = makeProject({ id: "project-surviving", name: "Surviving project" });
    useProjectStore.setState({ projects: [deleted, surviving] });
    useSidebarNavigationStore.setState({
      projects: [
        {
          id: deleted.id,
          name: deleted.name,
          isFavorite: false,
          canRename: true,
          activityAt: deleted.updatedAt,
          hasRunningActivity: false,
          chats: [],
          chatsNextCursor: null,
          chatsHasMore: false,
        },
        {
          id: surviving.id,
          name: surviving.name,
          isFavorite: false,
          canRename: true,
          activityAt: surviving.updatedAt,
          hasRunningActivity: false,
          chats: [],
          chatsNextCursor: null,
          chatsHasMore: false,
        },
      ],
      activeProjectId: deleted.id,
    });
    globalThis.fetch = mock(() => Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch;

    await useProjectStore.getState().deleteProject(deleted.id);

    expect(useSidebarNavigationStore.getState().projects.map((p) => p.id)).toEqual([surviving.id]);
  });
});
