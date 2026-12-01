import { expect, test } from "bun:test";
import type { Teammate } from "@/lib/teammate-roster";
import { teammateAssigneeChoice } from "./assignee-choice";

const member = (projectAccess: Teammate["projectAccess"]): Teammate => ({
  id: "person",
  name: "Person",
  email: "p@test.local",
  avatarUrl: null,
  jobTitle: "Designer",
  department: null,
  isViewer: false,
  projectAccess,
  lastAssignedByMeAt: null,
});
test("an editor can be assigned without granting access", () => {
  expect(teammateAssigneeChoice(member("edit"), true, false)).toEqual({
    value: { kind: "person", userId: "person" },
    options: { addToProject: false, useTalentBrief: false },
  });
});
test("outsiders and project viewers need the add permission, and produce the explicit edit grant", () => {
  for (const access of ["none", "view"] as const) {
    expect(teammateAssigneeChoice(member(access), true, false)).toBeNull();
    expect(teammateAssigneeChoice(member(access), true, true)?.options).toEqual({
      addToProject: true,
      useTalentBrief: false,
    });
  }
});
test("a stale project roster never assigns or grants access", () => {
  expect(teammateAssigneeChoice(member("edit"), false, true)).toBeNull();
});
