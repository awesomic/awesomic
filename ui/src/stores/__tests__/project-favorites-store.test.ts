import { describe, expect, mock, test } from "bun:test";
import { parseProjectRailPreferences, serializeProjectRailPreferences } from "../../lib/project-rail-preferences";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import {
  createProjectFavoritesStore,
  type ProjectFavoritesApi,
  type ProjectFavoritesLegacyStorage,
} from "../project-favorites-store";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_PROJECT_ID = "55555555-5555-4555-8555-555555555555";
const storage = new Map<string, string>();

function storeLegacyPreferences(favoriteProjectIds: string[]) {
  storage.set(
    STORAGE_KEYS.projectRailPreferences,
    JSON.stringify({
      orderedProjectIds: ["order-1", "order-2"],
      favoriteProjectIds,
      expandedProjectIds: ["expanded-1"],
      collapsedProjectIds: ["collapsed-1"],
      railCollapsed: true,
    }),
  );
}

function harness(overrides: Partial<ProjectFavoritesApi> = {}) {
  const api: ProjectFavoritesApi = {
    importProjectFavorites: mock(async () => ({ favoriteProjectIds: [], importClaimed: true })),
    favoriteProject: mock(async (projectId) => ({ projectId, isFavorite: true })),
    unfavoriteProject: mock(async (projectId) => ({ projectId, isFavorite: false })),
    ...overrides,
  };
  const legacyStorage: ProjectFavoritesLegacyStorage = {
    readFavoriteProjectIds: () =>
      parseProjectRailPreferences(storage.get(STORAGE_KEYS.projectRailPreferences) ?? null).favoriteProjectIds,
    retireFavoriteProjectIds: () => {
      const current = parseProjectRailPreferences(storage.get(STORAGE_KEYS.projectRailPreferences) ?? null);
      storage.set(
        STORAGE_KEYS.projectRailPreferences,
        serializeProjectRailPreferences({ ...current, favoriteProjectIds: [] }),
      );
    },
  };
  return { api, store: createProjectFavoritesStore(api, legacyStorage) };
}

describe("project favorites store", () => {
  test("hydrates from project snapshots without importing empty legacy state", async () => {
    storage.clear();
    const h = harness();
    await h.store.getState().hydrateFromProjects([
      { id: PROJECT_ID, isFavorite: true },
      { id: OTHER_PROJECT_ID, isFavorite: false },
    ]);
    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
    expect(h.api.importProjectFavorites).not.toHaveBeenCalled();
  });

  test("imports legacy ids and retires only favorites after confirmation", async () => {
    storage.clear();
    storeLegacyPreferences([PROJECT_ID, PROJECT_ID]);
    const h = harness({
      importProjectFavorites: mock(async () => ({ favoriteProjectIds: [PROJECT_ID], importClaimed: true })),
    });
    await h.store.getState().hydrateFromProjects([]);
    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
    expect(JSON.parse(storage.get(STORAGE_KEYS.projectRailPreferences) ?? "{}")).toEqual({
      orderedProjectIds: ["order-1", "order-2"],
      favoriteProjectIds: [],
      expandedProjectIds: ["expanded-1"],
      collapsedProjectIds: ["collapsed-1"],
      railCollapsed: true,
    });
  });

  test("unclaimed inaccessible-only import preserves legacy ids", async () => {
    storage.clear();
    storeLegacyPreferences([PROJECT_ID]);
    const h = harness({
      importProjectFavorites: mock(async () => ({ favoriteProjectIds: [], importClaimed: false })),
    });
    await h.store.getState().hydrateFromProjects([]);
    expect(JSON.parse(storage.get(STORAGE_KEYS.projectRailPreferences) ?? "{}").favoriteProjectIds).toEqual([
      PROJECT_ID,
    ]);
  });

  test("optimistic favorite is visible before await and reconciles to server truth", async () => {
    storage.clear();
    let resolve!: (value: { projectId: string; isFavorite: boolean }) => void;
    const favorite = mock(() => new Promise<{ projectId: string; isFavorite: boolean }>((done) => (resolve = done)));
    const h = harness({ favoriteProject: favorite });

    const pending = h.store.getState().toggleFavorite(PROJECT_ID);
    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
    await Promise.resolve();
    expect(favorite).toHaveBeenCalledTimes(1);
    resolve({ projectId: PROJECT_ID, isFavorite: false });
    await pending;
    expect(h.store.getState().favoriteProjectIds).toEqual([]);
  });

  test("failed prerequisite import rolls back and preserves legacy favorites", async () => {
    storage.clear();
    storeLegacyPreferences([OTHER_PROJECT_ID]);
    const favorite = mock(async (projectId: string) => ({ projectId, isFavorite: true }));
    const h = harness({
      importProjectFavorites: mock(async () => {
        throw new Error("import unavailable");
      }),
      favoriteProject: favorite,
    });

    const pending = h.store.getState().toggleFavorite(PROJECT_ID);
    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
    await expect(pending).rejects.toThrow("import unavailable");
    expect(favorite).not.toHaveBeenCalled();
    expect(h.store.getState().favoriteProjectIds).toEqual([]);
    expect(JSON.parse(storage.get(STORAGE_KEYS.projectRailPreferences) ?? "{}").favoriteProjectIds).toEqual([
      OTHER_PROJECT_ID,
    ]);
  });

  test("coalesces same-project clicks while one mutation is pending", async () => {
    storage.clear();
    let resolve!: (value: { projectId: string; isFavorite: boolean }) => void;
    const favorite = mock(() => new Promise<{ projectId: string; isFavorite: boolean }>((done) => (resolve = done)));
    const h = harness({ favoriteProject: favorite });

    const first = h.store.getState().toggleFavorite(PROJECT_ID);
    const second = h.store.getState().toggleFavorite(PROJECT_ID);
    await Promise.resolve();
    expect(favorite).toHaveBeenCalledTimes(1);
    resolve({ projectId: PROJECT_ID, isFavorite: true });
    await Promise.all([first, second]);
    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
  });

  test("reset invalidates an in-flight mutation from the previous user", async () => {
    storage.clear();
    let resolve!: (value: { projectId: string; isFavorite: boolean }) => void;
    const favorite = mock(() => new Promise<{ projectId: string; isFavorite: boolean }>((done) => (resolve = done)));
    const h = harness({ favoriteProject: favorite });

    const pending = h.store.getState().toggleFavorite(PROJECT_ID);
    await Promise.resolve();
    h.store.getState().reset();
    resolve({ projectId: PROJECT_ID, isFavorite: true });
    await pending;

    expect(h.store.getState().favoriteProjectIds).toEqual([]);
    expect(h.store.getState().pendingProjectIds).toEqual([]);
  });

  test("reset invalidates an older project-list hydration snapshot", async () => {
    storage.clear();
    const h = harness();
    const snapshotVersion = h.store.getState().mutationVersion;

    h.store.getState().reset();
    await h.store.getState().hydrateFromProjects([{ id: PROJECT_ID, isFavorite: true }], snapshotVersion);

    expect(h.store.getState().favoriteProjectIds).toEqual([]);
  });

  test("does not let an older project-list snapshot overwrite a completed mutation", async () => {
    storage.clear();
    const h = harness();
    const snapshotVersion = h.store.getState().mutationVersion;

    await h.store.getState().toggleFavorite(PROJECT_ID);
    await h.store.getState().hydrateFromProjects([{ id: PROJECT_ID, isFavorite: false }], snapshotVersion);

    expect(h.store.getState().favoriteProjectIds).toEqual([PROJECT_ID]);
  });

  test("reconciles only visible bounded project ids without dropping off-page favorites", async () => {
    const h = harness();
    h.store.setState({ favoriteProjectIds: [PROJECT_ID, OTHER_PROJECT_ID], isHydrated: true });

    await h.store.getState().reconcileVisibleProjects([
      { id: PROJECT_ID, isFavorite: false },
      { id: "66666666-6666-4666-8666-666666666666", isFavorite: true },
    ]);

    expect(h.store.getState().favoriteProjectIds).toEqual([OTHER_PROJECT_ID, "66666666-6666-4666-8666-666666666666"]);
  });
});
