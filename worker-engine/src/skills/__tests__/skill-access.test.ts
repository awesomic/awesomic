import { describe, expect, test } from "bun:test";
import { canReadSkill } from "../skill-access.ts";

const ACTOR = {
  userId: "11111111-1111-4111-8111-111111111111",
  teamId: "22222222-2222-4222-8222-222222222222",
};

describe("canReadSkill", () => {
  test("preserves creator, teammate, and public catalog visibility", () => {
    expect(
      canReadSkill({ created_by: ACTOR.userId, owner_team_id: null, status: "archived", visibility: "private" }, ACTOR),
    ).toBe(true);
    expect(
      canReadSkill(
        {
          created_by: "other-user",
          owner_team_id: ACTOR.teamId,
          status: "draft",
          visibility: "team",
        },
        ACTOR,
      ),
    ).toBe(true);
    expect(
      canReadSkill({ created_by: "other-user", owner_team_id: null, status: "active", visibility: "public" }, ACTOR),
    ).toBe(true);
  });

  test("denies another user's private or archived skill", () => {
    expect(
      canReadSkill(
        {
          created_by: "other-user",
          owner_team_id: ACTOR.teamId,
          status: "active",
          visibility: "private",
        },
        ACTOR,
      ),
    ).toBe(false);
    expect(
      canReadSkill({ created_by: "other-user", owner_team_id: null, status: "archived", visibility: "public" }, ACTOR),
    ).toBe(false);
  });
});
