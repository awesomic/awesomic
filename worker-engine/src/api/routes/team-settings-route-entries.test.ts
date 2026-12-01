import { describe, expect, test } from "bun:test";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createTeamSettingsRouteEntries } from "./team-settings-route-entries.ts";

const pool = {} as PgPool;
const passThroughAuth =
  (handler: AuthHandler) =>
  (req: Request): Promise<Response> =>
    Promise.resolve(handler(req, {} as AuthContext));

function entries(overrides: Partial<Parameters<typeof createTeamSettingsRouteEntries>[0]> = {}) {
  return createTeamSettingsRouteEntries({
    pool,
    internalAdmissionMode: "public",
    withAuth: passThroughAuth,
    ...overrides,
  });
}

describe("team-settings route entries", () => {
  test("registers the settings, usage, join-code and member routes under distinct ids", () => {
    const registered = entries();
    const routes = registered.map((entry) => `${[entry.method].flat().join(",")} ${entry.path ?? ""}`);
    for (const route of [
      "GET /teams/settings",
      "PATCH /teams/settings",
      "GET /teams/usage",
      "POST /teams/join-code",
      "DELETE /teams/join-code",
    ]) {
      expect(routes).toContain(route);
    }
    // The prefix-matched families carry no path template, so they are matched by
    // `when` instead — assert on the predicate rather than on an empty path.
    const ids = registered.map((entry) => entry.id);
    expect(ids).toContain("join.validate");
    expect(ids).toContain("join.accept");
    expect(ids).toContain("teams.members.patch");
    expect(ids).toContain("teams.members.delete");
    expect(new Set(ids).size).toBe(registered.length);
  });

  test("join.validate stays public and the rest stay authenticated", () => {
    const access = new Map(entries().map((entry) => [entry.id, entry.access]));
    expect(access.get("join.validate")).toBe("public");
    expect(access.get("join.accept")).toBe("auth");
    expect(access.get("teams.members.delete")).toBe("auth");
    // The logo bytes are public (an <img>/<link rel="icon"> sends no bearer); changing them is not.
    expect(access.get("teams.logo.get")).toBe("public");
    expect(access.get("teams.logo.upload")).toBe("auth");
    expect(access.get("teams.logo.delete")).toBe("auth");
  });

  test("the prefix predicates match exactly the paths they used to", () => {
    const byId = new Map(entries().map((entry) => [entry.id, entry]));
    const matches = (id: string, pathname: string) => byId.get(id)?.when?.({ method: "GET", pathname }) ?? false;
    expect(matches("join.validate", "/join/abc123")).toBe(true);
    expect(matches("join.validate", "/teams/settings")).toBe(false);
    expect(matches("teams.members.delete", "/teams/members/9f1c")).toBe(true);
    expect(matches("teams.members.delete", "/teams/members")).toBe(false);
    expect(matches("teams.logo.get", "/teams/550e8400-e29b-41d4-a716-446655440000/logo")).toBe(true);
    expect(matches("teams.logo.get", "/teams/settings/logo")).toBe(false);
    expect(matches("teams.logo.get", "/teams/../users/logo")).toBe(false);
  });

  test("mounts without the billing dependency, and with it", () => {
    // Removal must keep working when billing is not wired: the seat-booking
    // dependency is optional by design, and a missing one must not throw here.
    expect(() => entries()).not.toThrow();
    expect(() => entries({ scheduleMemberToFree: async () => ({ booked: true }) as never })).not.toThrow();
  });
});
