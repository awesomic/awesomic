import { beforeEach, describe, expect, test } from "bun:test";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { FILES_SORT_DEFAULT_DIR, useFilesNavStore } = await import("../files-nav-store");

beforeEach(() => {
  globalThis.localStorage.clear();
  useFilesNavStore.getState().reset();
  globalThis.localStorage.clear();
});

describe("files-nav-store", () => {
  test("bindProject preserves a same-project virtual location", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.navigateToVirtualPath("project-a", "real-folder", ["AI Workshop", "slides"]);

    useFilesNavStore.getState().bindProject("project-a");

    expect(useFilesNavStore.getState().location).toEqual({
      projectId: "project-a",
      realFolderId: "real-folder",
      virtualPath: ["AI Workshop", "slides"],
    });
  });

  test("bindProject synchronously clears location and finder controls for another project", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.navigateToVirtualPath("project-a", null, ["AI Workshop"]);
    store.setSearch("slides");
    store.setSourceFilter("generated");

    useFilesNavStore.getState().bindProject("project-b");

    expect(useFilesNavStore.getState()).toMatchObject({
      location: { projectId: "project-b", realFolderId: null, virtualPath: [] },
      search: "",
      sourceFilter: "all",
      actions: {},
    });
  });

  test("real-folder navigation clears the virtual path atomically", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.navigateToVirtualPath("project-a", "real-parent", ["images"]);

    useFilesNavStore.getState().navigateToRealFolder("project-a", "durable-folder");

    expect(useFilesNavStore.getState().location).toEqual({
      projectId: "project-a",
      realFolderId: "durable-folder",
      virtualPath: [],
    });
  });

  test("navigation for a stale project cannot overwrite the active project", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-b");

    store.navigateToVirtualPath("project-a", null, ["stale"]);

    expect(useFilesNavStore.getState().location).toEqual({
      projectId: "project-b",
      realFolderId: null,
      virtualPath: [],
    });
  });

  test("a file focus request lands only on the bound project and never survives a project switch", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");

    store.focusFile("project-b", "file-from-another-project");
    expect(useFilesNavStore.getState().focusedFile).toBeNull();

    store.focusFile("project-a", "makefile");
    expect(useFilesNavStore.getState().focusedFile).toEqual({ projectId: "project-a", fileId: "makefile" });

    useFilesNavStore.getState().bindProject("project-b");
    expect(useFilesNavStore.getState().focusedFile).toBeNull();
  });

  test("a file focus request is consumed once and never persisted", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.focusFile("project-a", "makefile");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.filesNavigation) ?? "").not.toContain("makefile");

    useFilesNavStore.getState().clearFocusedFile();
    expect(useFilesNavStore.getState().focusedFile).toBeNull();
  });

  test("shared mutation counter remains pending until every surface finishes", () => {
    const store = useFilesNavStore.getState();

    store.beginLocationMutation();
    store.beginLocationMutation();
    expect(useFilesNavStore.getState().locationMutationPending).toBe(2);

    useFilesNavStore.getState().endLocationMutation();
    expect(useFilesNavStore.getState().locationMutationPending).toBe(1);

    useFilesNavStore.getState().endLocationMutation();
    useFilesNavStore.getState().endLocationMutation();
    expect(useFilesNavStore.getState().locationMutationPending).toBe(0);
  });

  test("restores the active project folder from local storage after a reload", async () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.navigateToVirtualPath("project-a", "durable-folder", ["AI Workshop", "slides"]);
    const persisted = globalThis.localStorage.getItem(STORAGE_KEYS.filesNavigation);

    expect(persisted).not.toBeNull();

    useFilesNavStore.getState().reset();
    globalThis.localStorage.setItem(STORAGE_KEYS.filesNavigation, persisted ?? "");
    await useFilesNavStore.persist.rehydrate();
    useFilesNavStore.getState().bindProject("project-a");

    expect(useFilesNavStore.getState().location).toEqual({
      projectId: "project-a",
      realFolderId: "durable-folder",
      virtualPath: ["AI Workshop", "slides"],
    });
  });

  test("picking a sort key adopts that key's natural direction", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");

    useFilesNavStore.getState().setSortKey("name");
    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "name", sortDir: "asc" });

    useFilesNavStore.getState().setSortKey("date");
    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "date", sortDir: "desc" });

    expect(FILES_SORT_DEFAULT_DIR).toEqual({ manual: "desc", name: "asc", kind: "asc", date: "desc", size: "desc" });
  });

  test("an explicit direction survives until the key changes", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.setSortKey("name");

    useFilesNavStore.getState().setSortDir("desc");
    expect(useFilesNavStore.getState().sortDir).toBe("desc");

    useFilesNavStore.getState().setSortKey("size");
    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "size", sortDir: "desc" });
  });

  test("switching projects keeps the chosen sort but drops search and the source filter", () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.setSortKey("name");
    useFilesNavStore.getState().setSortDir("desc");
    useFilesNavStore.getState().setSearch("slides");
    useFilesNavStore.getState().setSourceFilter("generated");

    useFilesNavStore.getState().bindProject("project-b");

    expect(useFilesNavStore.getState()).toMatchObject({
      sortKey: "name",
      sortDir: "desc",
      search: "",
      sourceFilter: "all",
    });
  });

  test("restores the chosen sort from local storage after a reload", async () => {
    const store = useFilesNavStore.getState();
    store.bindProject("project-a");
    store.setSortKey("kind");
    useFilesNavStore.getState().setSortDir("desc");
    const persisted = globalThis.localStorage.getItem(STORAGE_KEYS.filesNavigation);

    useFilesNavStore.getState().reset();
    globalThis.localStorage.setItem(STORAGE_KEYS.filesNavigation, persisted ?? "");
    await useFilesNavStore.persist.rehydrate();

    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "kind", sortDir: "desc" });
  });

  test("ignores a persisted sort that is not a real key or direction", async () => {
    globalThis.localStorage.setItem(
      STORAGE_KEYS.filesNavigation,
      JSON.stringify({ state: { location: null, sortKey: "colour", sortDir: "sideways" } }),
    );

    await useFilesNavStore.persist.rehydrate();

    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "manual", sortDir: "desc" });
  });

  test("a prototype-chain sort key is rejected like any other invalid value", async () => {
    globalThis.localStorage.setItem(
      STORAGE_KEYS.filesNavigation,
      JSON.stringify({ state: { location: null, sortKey: "toString", sortDir: "asc" } }),
    );

    await useFilesNavStore.persist.rehydrate();

    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "manual", sortDir: "desc" });
  });

  test("a rejected key discards the direction stored beside it", async () => {
    globalThis.localStorage.setItem(
      STORAGE_KEYS.filesNavigation,
      JSON.stringify({ state: { location: null, sortKey: "colour", sortDir: "asc" } }),
    );

    await useFilesNavStore.persist.rehydrate();

    // "manual" + "asc" would read oldest-first in the list, where it has always
    // read newest-first.
    expect(useFilesNavStore.getState()).toMatchObject({ sortKey: "manual", sortDir: "desc" });
  });

  test("ignores malformed persisted navigation instead of hydrating an invalid folder", async () => {
    globalThis.localStorage.setItem(
      STORAGE_KEYS.filesNavigation,
      JSON.stringify({ state: { location: { projectId: "project-a", realFolderId: 42, virtualPath: "slides" } } }),
    );

    await useFilesNavStore.persist.rehydrate();

    expect(useFilesNavStore.getState().location).toBeNull();
  });
});
