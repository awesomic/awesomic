import { describe, expect, it } from "bun:test";
import { buildRecentsTeamFilterMembers } from "../recents-filter";

describe("buildRecentsTeamFilterMembers", () => {
  it("uses real team members and excludes the current user", () => {
    const members = buildRecentsTeamFilterMembers({
      currentUserId: "u1",
      members: [
        { id: "u1", name: "Alex", email: "alex@example.test" },
        { id: "u2", name: "Roman", email: "roman@example.test" },
      ],
      tasks: [{ createdBy: "u3", creatorName: "Task Creator" }],
    });

    expect(members).toEqual([{ id: "u2", name: "Roman" }]);
  });

  it("falls back to real task creators when team members are unavailable", () => {
    const members = buildRecentsTeamFilterMembers({
      currentUserId: "u1",
      members: [],
      tasks: [
        { createdBy: "u2", creatorName: "Stacy" },
        { createdBy: "u2", creatorName: "Stacy" },
        { createdBy: null, creatorName: "Unknown" },
      ],
    });

    expect(members).toEqual([{ id: "u2", name: "Stacy" }]);
  });
});
