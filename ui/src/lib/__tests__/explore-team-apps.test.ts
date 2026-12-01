import { describe, expect, test } from "bun:test";
import type { McpServer } from "../../api/mcp";
import {
  customAppScopeBadgeLabel,
  customAppScopeLabel,
  customAppToolCountLabel,
  exploreTeamApps,
} from "../explore-team-apps";

const server = (slug: string, sourceKind: McpServer["sourceKind"] = "system", setUp = false) =>
  ({ id: `id-${slug}`, slug, sourceKind, installed: setUp, connected: setUp }) as McpServer;
const LISTED = new Set(["browser", "video-studio"]);

describe("Explore's team apps", () => {
  test("drops internal apps, Awesomic's own listed apps and curated brands, and keeps the team's own apps", () => {
    const { team, custom } = exploreTeamApps(
      [
        server("browser"),
        server("deploy"),
        server("quality"),
        server("github", "verified_remote"),
        server("slack", "verified_remote"),
        server("figma", "verified_remote"),
        server("video-studio", "verified_proxy"),
        server("team-linear", "team_private"),
        server("github", "team_private"),
        server("browser", "team_private"),
        server("catalog-notes", "verified_remote"),
      ],
      LISTED,
    );
    // Only the team's own apps are custom, even when one reuses a listed or curated slug.
    expect(custom.map((app) => `${app.slug}:${app.sourceKind}`)).toEqual([
      "team-linear:team_private",
      "github:team_private",
      "browser:team_private",
    ]);
    expect(team.map((app) => app.slug)).toEqual(["catalog-notes"]);
  });

  test("a curated brand the team installed or connected keeps its row", () => {
    const { team, custom } = exploreTeamApps(
      [server("figma", "verified_remote", true), server("slack", "verified_remote")],
      LISTED,
    );
    expect(team.map((app) => app.slug)).toEqual(["figma"]);
    expect(custom).toEqual([]);
  });

  test("an MCP app the catalog does not list stays under Your team", () => {
    expect(exploreTeamApps([server("acme-search", "verified_remote")], LISTED).team.map((app) => app.slug)).toEqual([
      "acme-search",
    ]);
  });

  test("labels custom apps by owner and scope", () => {
    const user = { id: "user-1", teamRole: null, role: "user" };
    const app = { ...server("team-notes", "team_private"), createdBy: "user-1", scopeType: "user" } as McpServer;
    expect(customAppScopeBadgeLabel(app, user)).toBe("Your app · Just me");
    expect(customAppScopeBadgeLabel({ ...app, createdBy: "teammate-1", scopeType: "team" }, user)).toBe(
      "Custom app · Team",
    );
    expect(customAppScopeBadgeLabel(server("browser"), user)).toBeNull();
    expect(customAppScopeLabel(app)).toBe("Just me");
    expect(customAppScopeLabel({ ...app, scopeType: null } as McpServer)).toBeNull();
    expect(customAppScopeLabel(server("browser"))).toBeNull();
  });
});

describe("customAppToolCountLabel", () => {
  test("counts the connected tools, and says so when the server listed more than were kept", () => {
    expect(customAppToolCountLabel(1, 1)).toBe("We found 1 tool");
    expect(customAppToolCountLabel(12, 12)).toBe("We found 12 tools");
    expect(customAppToolCountLabel(12, null)).toBe("We found 12 tools");
    expect(customAppToolCountLabel(100, 135)).toBe("We found 135 tools and listed the first 100");
  });
});
