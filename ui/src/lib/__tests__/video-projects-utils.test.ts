import { describe, expect, it } from "bun:test";
import type { VideoProject } from "../../api/video-studio";
import {
  formatPlatformLabel,
  removeProject,
  replaceProjectTitle,
  sortProjectsByUpdated,
} from "../video-projects-utils";

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "p1",
    teamId: "t1",
    createdBy: "u1",
    title: "Untitled Video",
    platform: "instagram_reels",
    aspectRatio: "9:16",
    durationTargetSeconds: 30,
    objective: null,
    brandNotes: null,
    finalExportAssetId: null,
    status: "draft",
    schemaVersion: 1,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("formatPlatformLabel", () => {
  it("renders the human platform label", () => {
    expect(formatPlatformLabel(makeProject())).toBe("Instagram Reels");
  });

  it("uses the preset label for each platform", () => {
    expect(formatPlatformLabel(makeProject({ platform: "universal" }))).toBe("Universal");
  });
});

describe("sortProjectsByUpdated", () => {
  it("orders newest updatedAt first", () => {
    const older = makeProject({ id: "old", updatedAt: "2026-05-01T00:00:00.000Z" });
    const newer = makeProject({ id: "new", updatedAt: "2026-05-10T00:00:00.000Z" });
    expect(sortProjectsByUpdated([older, newer]).map((p) => p.id)).toEqual(["new", "old"]);
  });

  it("does not mutate the input array", () => {
    const input = [
      makeProject({ id: "a", updatedAt: "2026-05-01T00:00:00.000Z" }),
      makeProject({ id: "b", updatedAt: "2026-05-10T00:00:00.000Z" }),
    ];
    sortProjectsByUpdated(input);
    expect(input.map((p) => p.id)).toEqual(["a", "b"]);
  });
});

describe("replaceProjectTitle", () => {
  it("replaces the title of the matching project only", () => {
    const list = [makeProject({ id: "a", title: "A" }), makeProject({ id: "b", title: "B" })];
    const next = replaceProjectTitle(list, "b", "Renamed");
    expect(next.find((p) => p.id === "b")?.title).toBe("Renamed");
    expect(next.find((p) => p.id === "a")?.title).toBe("A");
  });

  it("returns a new array without mutating the input", () => {
    const list = [makeProject({ id: "a", title: "A" })];
    const next = replaceProjectTitle(list, "a", "Renamed");
    expect(next).not.toBe(list);
    expect(list[0]?.title).toBe("A");
  });

  it("leaves the list unchanged when no id matches", () => {
    const list = [makeProject({ id: "a", title: "A" })];
    expect(replaceProjectTitle(list, "missing", "X").map((p) => p.title)).toEqual(["A"]);
  });
});

describe("removeProject", () => {
  it("removes the matching project and keeps the rest", () => {
    const list = [makeProject({ id: "a" }), makeProject({ id: "b" })];
    expect(removeProject(list, "a").map((p) => p.id)).toEqual(["b"]);
  });

  it("returns a new array without mutating the input", () => {
    const list = [makeProject({ id: "a" })];
    const next = removeProject(list, "a");
    expect(next).not.toBe(list);
    expect(list.length).toBe(1);
  });
});
