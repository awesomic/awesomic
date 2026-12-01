import { describe, expect, test } from "bun:test";
import {
  defaultTeammatePick,
  type Teammate,
  teammateAddToProjectHint,
  teammatePickAccess,
  teammateSections,
  teammateSubtitle,
  toTeammates,
} from "../teammate-roster";

const person = (id: string, overrides: Partial<Teammate> = {}): Teammate => ({
  id,
  name: id,
  email: `${id.toLowerCase()}@x.test`,
  avatarUrl: null,
  jobTitle: null,
  department: null,
  isViewer: false,
  projectAccess: "edit",
  lastAssignedByMeAt: null,
  ...overrides,
});

describe("toTeammates", () => {
  test("keeps and marks the viewer, names a nameless member by email, and reads missing fields safely", () => {
    expect(
      toTeammates(
        [
          { id: "me", name: "Owner", email: "owner@x.test", role: "owner", avatarUrl: null },
          { id: "u2", name: "  ", email: "designer@x.test", role: "member", avatarUrl: "a.png" },
          {
            id: "u3",
            name: "Ada",
            email: "ada@x.test",
            role: "member",
            avatarUrl: null,
            jobTitle: " Brand designer ",
            groupName: "Design",
            lastAssignedByMeAt: "2026-10-01T00:00:00.000Z",
            projectAccess: "view",
          },
        ],
        "me",
      ),
    ).toEqual([
      {
        id: "me",
        name: "Owner",
        email: "owner@x.test",
        avatarUrl: null,
        jobTitle: null,
        department: "Owner",
        isViewer: true,
        projectAccess: "edit",
        lastAssignedByMeAt: null,
      },
      {
        id: "u2",
        name: "designer@x.test",
        email: "designer@x.test",
        avatarUrl: "a.png",
        jobTitle: null,
        department: null,
        isViewer: false,
        projectAccess: "edit",
        lastAssignedByMeAt: null,
      },
      {
        id: "u3",
        name: "Ada",
        email: "ada@x.test",
        avatarUrl: null,
        jobTitle: "Brand designer",
        department: "Design",
        isViewer: false,
        projectAccess: "view",
        lastAssignedByMeAt: "2026-10-01T00:00:00.000Z",
      },
    ]);
  });
});

test("the second line is Title · Department, else whichever is known, else the email", () => {
  expect(teammateSubtitle(person("Ada", { jobTitle: "Brand designer", department: "Design" }))).toBe(
    "Brand designer · Design",
  );
  expect(teammateSubtitle(person("Ada", { department: "Admin" }))).toBe("Admin");
  expect(teammateSubtitle(person("Ada"))).toBe("ada@x.test");
});

describe("teammateSections", () => {
  const roster = [
    person("Zoe"),
    person("Maya", { lastAssignedByMeAt: "2026-10-02T00:00:00.000Z" }),
    person("Me", { isViewer: true }),
    person("Bob", { lastAssignedByMeAt: "2026-09-01T00:00:00.000Z" }),
    person("Anna"),
    person("Vik", { projectAccess: "view", jobTitle: "Copywriter" }),
    person("Ola", { projectAccess: "none", lastAssignedByMeAt: "2026-10-03T00:00:00.000Z" }),
  ];

  test("puts you first, then the most recently assigned, then by name; outsiders in their own section", () => {
    const sections = teammateSections(roster);
    expect(sections.inProject.map((t) => t.id)).toEqual(["Me", "Maya", "Bob", "Anna", "Zoe"]);
    expect(sections.notInProject.map((t) => t.id)).toEqual(["Ola", "Vik"]);
  });

  test("filters both sections by name, email, title or department, case-insensitively", () => {
    expect(teammateSections(roster, "COPY").notInProject.map((t) => t.id)).toEqual(["Vik"]);
    expect(teammateSections(roster, "copy").inProject).toEqual([]);
    expect(teammateSections(roster, "maya@x").inProject.map((t) => t.id)).toEqual(["Maya"]);
    const none = teammateSections(roster, "nobody");
    expect(none.inProject.length + none.notInProject.length).toBe(0);
  });
});

describe("defaultTeammatePick", () => {
  test("starts on the in-project person you assigned most recently, never an outsider", () => {
    expect(
      defaultTeammatePick([
        person("Bob", { lastAssignedByMeAt: "2026-09-01T00:00:00.000Z" }),
        person("Maya", { lastAssignedByMeAt: "2026-10-02T00:00:00.000Z" }),
        person("Ola", { projectAccess: "none", lastAssignedByMeAt: "2026-10-03T00:00:00.000Z" }),
      ])?.id,
    ).toBe("Maya");
  });

  test("picks yourself only when you were the last one you assigned, and nobody without history", () => {
    expect(defaultTeammatePick([person("Me", { isViewer: true }), person("Bob")])).toBeNull();
    expect(
      defaultTeammatePick([
        person("Me", { isViewer: true, lastAssignedByMeAt: "2026-10-05T00:00:00.000Z" }),
        person("Bob", { lastAssignedByMeAt: "2026-10-01T00:00:00.000Z" }),
      ])?.id,
    ).toBe("Me");
  });
});

test("a pick outside the project is added by an owner and explained to everyone else", () => {
  expect(teammatePickAccess(person("Maya Chen"), false, "Brand")).toEqual({ kind: "ready" });
  expect(teammatePickAccess(person("Maya Chen", { projectAccess: "view" }), true, "Brand")).toEqual({
    kind: "will-add",
  });
  expect(teammatePickAccess(person("Maya Chen", { projectAccess: "none" }), false, "Brand")).toEqual({
    kind: "blocked",
    reason: "Maya isn't in Brand. Ask the project owner to add them, or pick someone else.",
  });
});

test("the add hint names the assignee by first name", () => {
  expect(teammateAddToProjectHint(person("Ada Lovelace"), "Brand")).toBe("Ada will get edit access to Brand.");
});
