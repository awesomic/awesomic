import { describe, expect, test } from "bun:test";
import { type NavSectionId, sectionForPath } from "./section-for-path";

const cases: ReadonlyArray<readonly [string, NavSectionId | null]> = [
  ["/board", "tasks"],
  ["/recents", "tasks"],
  ["/projects", "projects"],
  ["/projects/p1/files", "projects"],
  ["/projects/p1/server", "projects"],
  ["/tasks/t1", "tasks"],
  ["/t/t1", "tasks"],
  ["/scheduled", "tasks"],
  ["/new", "tasks"],
  ["/new-task", "tasks"],
  ["/messages", "messages"],
  ["/chats/c1", "messages"],
  ["/explore", "explore"],
  ["/explore/skills", "explore"],
  ["/explore-luma", "explore"],
  ["/video-studio", "explore"],
  ["/video-studio/v1/edit", "explore"],
  ["/submissions", "explore"],
  ["/submissions/new", "explore"],
  ["/trends", "explore"],
  ["/skills/s", "explore"],
  ["/agent-tools/x", "explore"],
  ["/settings", "settings"],
  ["/settings/team", "settings"],
  ["/settings/billing", "settings"],
  ["/referrals", "settings"],
  ["/admin", "admin"],
  ["/admin/users", "admin"],
  ["/admin/users/u1/usage", "admin"],
  ["/u/u1", null],
  ["/showcase/s1", null],
  ["/link", null],
  ["/pricing", null],
  ["/", null],
];

describe("sectionForPath", () => {
  for (const [path, section] of cases) {
    test(`${path} → ${section ?? "neutral"}`, () => {
      expect(sectionForPath(path)).toBe(section);
    });
  }

  test("matches whole path segments, not string prefixes", () => {
    expect(sectionForPath("/boardroom")).toBeNull();
    expect(sectionForPath("/messagesx")).toBeNull();
    expect(sectionForPath("/settingsfoo")).toBeNull();
    expect(sectionForPath("/tasksx")).toBeNull();
    expect(sectionForPath("/projectsx")).toBeNull();
  });
});
