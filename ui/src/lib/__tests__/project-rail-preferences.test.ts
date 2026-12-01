import { describe, expect, it } from "bun:test";
import {
  moveProjectId,
  orderProjectsByFavorites,
  orderProjectsByPreference,
  parseArchivedChatIds,
  parseProjectRailPreferences,
  readStoredProjectRailPreferences,
  retireLegacyProjectFavoriteIds,
  serializeArchivedChatIds,
  serializeProjectRailPreferences,
} from "../project-rail-preferences";
import { STORAGE_KEYS } from "../storage-keys";

const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => void storage.set(key, value),
  removeItem: (key) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

describe("project rail preferences", () => {
  const projects = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("orders projects by saved ids and appends new projects in server order", () => {
    expect(orderProjectsByPreference(projects, ["c", "a"])).toEqual([{ id: "c" }, { id: "a" }, { id: "b" }]);
  });

  it("drops duplicate and unknown saved ids", () => {
    expect(orderProjectsByPreference(projects, ["c", "missing", "c", "a"])).toEqual([
      { id: "c" },
      { id: "a" },
      { id: "b" },
    ]);
  });

  it("pins favorite projects first while preserving source order inside each group", () => {
    expect(orderProjectsByFavorites(projects, new Set(["c", "a"]))).toEqual([{ id: "a" }, { id: "c" }, { id: "b" }]);
  });

  it("moves a project id before the hovered target", () => {
    expect(moveProjectId(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveProjectId(["a", "b", "c"], "a", "c")).toEqual(["b", "a", "c"]);
  });

  it("returns null for invalid or no-op moves", () => {
    expect(moveProjectId(["a", "b", "c"], "a", "a")).toBeNull();
    expect(moveProjectId(["a", "b", "c"], "missing", "a")).toBeNull();
    expect(moveProjectId(["a", "b", "c"], "a", "missing")).toBeNull();
  });

  it("parses only valid string-array fields from storage", () => {
    expect(
      parseProjectRailPreferences(
        JSON.stringify({
          orderedProjectIds: ["b", 1, "a"],
          favoriteProjectIds: ["c", "c"],
          expandedProjectIds: ["a", "a"],
          collapsedProjectIds: ["c"],
          railCollapsed: true,
        }),
      ),
    ).toEqual({
      orderedProjectIds: ["b", "a"],
      favoriteProjectIds: ["c"],
      expandedProjectIds: ["a"],
      collapsedProjectIds: ["c"],
      railCollapsed: true,
    });
    expect(parseProjectRailPreferences("{broken")).toEqual({
      orderedProjectIds: [],
      favoriteProjectIds: [],
      expandedProjectIds: [],
      collapsedProjectIds: [],
      railCollapsed: false,
    });
  });

  it("serializes preferences with duplicate ids removed", () => {
    expect(
      serializeProjectRailPreferences({
        orderedProjectIds: ["a", "a", "b"],
        favoriteProjectIds: ["c", "c"],
        expandedProjectIds: ["b", "b"],
        collapsedProjectIds: ["c", "c"],
        railCollapsed: true,
      }),
    ).toBe(
      JSON.stringify({
        orderedProjectIds: ["a", "b"],
        favoriteProjectIds: ["c"],
        expandedProjectIds: ["b"],
        collapsedProjectIds: ["c"],
        railCollapsed: true,
      }),
    );
  });

  it("retires only legacy favorites and preserves manual sidebar state", () => {
    storage.set(
      STORAGE_KEYS.projectRailPreferences,
      JSON.stringify({
        orderedProjectIds: ["b", "a"],
        favoriteProjectIds: ["a"],
        expandedProjectIds: ["a"],
        collapsedProjectIds: ["b"],
        railCollapsed: true,
      }),
    );

    retireLegacyProjectFavoriteIds();
    expect(readStoredProjectRailPreferences()).toEqual({
      orderedProjectIds: ["b", "a"],
      favoriteProjectIds: [],
      expandedProjectIds: ["a"],
      collapsedProjectIds: ["b"],
      railCollapsed: true,
    });
  });

  it("parses archived chat ids from storage", () => {
    expect(parseArchivedChatIds(JSON.stringify(["task-2", 4, "task-1", "task-2"]))).toEqual(["task-2", "task-1"]);
    expect(parseArchivedChatIds("{broken")).toEqual([]);
  });

  it("serializes archived chat ids with duplicates removed", () => {
    expect(serializeArchivedChatIds(["task-1", "task-1", "task-2"])).toBe(JSON.stringify(["task-1", "task-2"]));
  });
});
