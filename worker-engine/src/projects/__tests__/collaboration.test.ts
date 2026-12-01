import { describe, expect, test } from "bun:test";
import { deriveProjectAccessRole, type ProjectPermissionSeed } from "../collaboration.ts";

const TEAM_PRIVATE_PROJECT: ProjectPermissionSeed = {
  createdBy: "creator-user",
  visibility: "private",
  defaultAccess: "view",
  collaboratorRole: null,
  isTeamMember: true,
  hasProjectTeamMembership: true,
  hasTaskAsCreator: false,
  viewerScope: "team",
};

describe("deriveProjectAccessRole", () => {
  test("team owners can manage private projects created by teammates", () => {
    expect(
      deriveProjectAccessRole(TEAM_PRIVATE_PROJECT, {
        userId: "team-owner",
        userRole: "user",
        teamRole: "owner",
      }),
    ).toBe("owner");
  });

  test("team admins can manage private projects created by teammates", () => {
    expect(
      deriveProjectAccessRole(TEAM_PRIVATE_PROJECT, {
        userId: "team-admin",
        userRole: "user",
        teamRole: "admin",
      }),
    ).toBe("owner");
  });

  test("project creators can manage their own projects", () => {
    expect(
      deriveProjectAccessRole(TEAM_PRIVATE_PROJECT, {
        userId: "creator-user",
        userRole: "user",
        teamRole: "member",
      }),
    ).toBe("owner");
  });

  test("direct collaborators receive their assigned shared access", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, collaboratorRole: "viewer" },
        {
          userId: "shared-user",
          userRole: "user",
          teamRole: "member",
        },
      ),
    ).toBe("viewer");
  });

  test("team mates without explicit access cannot see private teammate projects", () => {
    expect(
      deriveProjectAccessRole(TEAM_PRIVATE_PROJECT, {
        userId: "other-user",
        userRole: "user",
        teamRole: "member",
      }),
    ).toBe("none");
  });

  test("team-visible projects are an explicit team share for team mates", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, visibility: "team", defaultAccess: "edit" },
        {
          userId: "other-user",
          userRole: "user",
          teamRole: "member",
        },
      ),
    ).toBe("editor");
  });

  test("orphaned task owners get viewer access to their old project (read-only escape)", () => {
    // Personal-team fallback (2026-05-06) moved teamless users into fresh
    // personal teams, but their pre-existing tasks stayed pinned to the old
    // team's project. The legacy backfill restored chat + preview, but the
    // canvas / files / design-md endpoints all 404'd because `withProjectAccess`
    // gated on team match. `hasTaskAsCreator` is the orphan escape hatch:
    // grants read access to the project surface around an owned task, never
    // editor — even if the team's default_access is "edit".
    expect(
      deriveProjectAccessRole(
        {
          ...TEAM_PRIVATE_PROJECT,
          visibility: "team",
          defaultAccess: "edit",
          isTeamMember: false,
          hasTaskAsCreator: true,
        },
        { userId: "orphan-user", userRole: "user", teamRole: null },
      ),
    ).toBe("viewer");
  });

  test("orphan escape stays viewer on a private project too", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, hasTaskAsCreator: true },
        { userId: "orphan-user", userRole: "user", teamRole: null },
      ),
    ).toBe("viewer");
  });

  test("orphan with no task ownership stays locked out", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, hasTaskAsCreator: false },
        { userId: "outsider", userRole: "user", teamRole: null },
      ),
    ).toBe("none");
  });

  test("team-role 'owner' on the user's OWN personal team does not unlock a foreign team's project", () => {
    // ctx.teamRole reflects the user's role in their CURRENT team. agentb449
    // is owner of his personal workspace. Without isTeamMember gating, the
    // existing "teamRole === owner ⇒ owner" branch would silently grant him
    // owner on Awesomic's Default Project just because he owns his own
    // personal team.
    expect(
      deriveProjectAccessRole(
        {
          ...TEAM_PRIVATE_PROJECT,
          visibility: "team",
          defaultAccess: "edit",
          isTeamMember: false,
          hasTaskAsCreator: true,
        },
        { userId: "orphan-owner-of-personal", userRole: "user", teamRole: "owner" },
      ),
    ).toBe("viewer");
  });

  test("a creator who still belongs to the project's team owns it from another current team", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, hasTaskAsCreator: true },
        { userId: "creator-user", userRole: "user", teamRole: null },
      ),
    ).toBe("owner");
  });

  describe("someone removed from the project's team", () => {
    const REMOVED = { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, hasProjectTeamMembership: false };

    test("no longer owns the project they created", () => {
      expect(deriveProjectAccessRole(REMOVED, { userId: "creator-user", userRole: "user", teamRole: "owner" })).toBe(
        "none",
      );
    });

    test("loses a direct share", () => {
      expect(
        deriveProjectAccessRole(
          { ...REMOVED, collaboratorRole: "editor" },
          { userId: "shared-user", userRole: "user", teamRole: "member" },
        ),
      ).toBe("none");
    });

    test("loses the legacy read-only escape too", () => {
      expect(
        deriveProjectAccessRole(
          { ...REMOVED, visibility: "team", hasTaskAsCreator: true },
          { userId: "orphan-user", userRole: "user", teamRole: "owner" },
        ),
      ).toBe("none");
    });
  });

  test("global admin stays owner regardless of the orphan hint", () => {
    expect(
      deriveProjectAccessRole(
        { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, hasTaskAsCreator: true },
        { userId: "global-admin", userRole: "admin", teamRole: null },
      ),
    ).toBe("owner");
  });

  describe("viewer scope (the member's team group)", () => {
    const member = { userId: "member-user", userRole: "user", teamRole: "member" };
    const TEAM_PROJECT: ProjectPermissionSeed = { ...TEAM_PRIVATE_PROJECT, visibility: "team", defaultAccess: "edit" };

    test("'own' gets nothing from team visibility", () => {
      expect(deriveProjectAccessRole({ ...TEAM_PROJECT, viewerScope: "own" }, member)).toBe("none");
      expect(deriveProjectAccessRole({ ...TEAM_PRIVATE_PROJECT, viewerScope: "own" }, member)).toBe("none");
    });

    test("'own' keeps what is theirs or shared with them", () => {
      expect(deriveProjectAccessRole({ ...TEAM_PROJECT, viewerScope: "own", createdBy: "member-user" }, member)).toBe(
        "owner",
      );
      expect(deriveProjectAccessRole({ ...TEAM_PROJECT, viewerScope: "own", collaboratorRole: "viewer" }, member)).toBe(
        "viewer",
      );
    });

    test("'team' is today's rule", () => {
      expect(deriveProjectAccessRole({ ...TEAM_PROJECT, viewerScope: "team" }, member)).toBe("editor");
      expect(deriveProjectAccessRole({ ...TEAM_PRIVATE_PROJECT, viewerScope: "team" }, member)).toBe("none");
    });

    test("'all' also sees private projects, as a viewer only", () => {
      expect(deriveProjectAccessRole({ ...TEAM_PRIVATE_PROJECT, viewerScope: "all" }, member)).toBe("viewer");
      expect(deriveProjectAccessRole({ ...TEAM_PROJECT, viewerScope: "all" }, member)).toBe("editor");
    });

    test("owners and admins see everything whatever the scope says", () => {
      const seed = { ...TEAM_PRIVATE_PROJECT, viewerScope: "own" as const };
      expect(deriveProjectAccessRole(seed, { ...member, teamRole: "owner" })).toBe("owner");
      expect(deriveProjectAccessRole(seed, { ...member, teamRole: "admin" })).toBe("owner");
      expect(deriveProjectAccessRole(seed, { ...member, userRole: "admin" })).toBe("owner");
    });

    test("the scope never grants anything outside the current team", () => {
      const elsewhere = { ...TEAM_PRIVATE_PROJECT, isTeamMember: false, viewerScope: "all" as const };
      expect(deriveProjectAccessRole(elsewhere, member)).toBe("none");
    });
  });
});
