import { describe, expect, test } from "bun:test";
import { readTeamBrand } from "@/agent/brief-planner/team-brand.ts";
import type { PgPool } from "@/db/pool.ts";

/**
 * The team's saved brand (AWE-244).
 *
 * The logo of a saved brand is shown only when it is this team's own Studio
 * asset: a row that points at another team's asset, or at a site on the
 * internet, would make the browser fetch it.
 */

const TEAM = "66666666-6666-4666-8666-666666666666";
const OTHER_TEAM = "77777777-7777-4777-8777-777777777777";

function poolWith(logoUrls: unknown): PgPool {
  return {
    query: async () => ({
      rows: [
        {
          name: "Saved Roastery",
          palette: { colors: ["#b45309", "#1c1917"] },
          logo_urls: logoUrls,
          tagline: "Quiet and warm",
        },
      ],
    }),
  } as unknown as PgPool;
}

describe("the team's saved brand", () => {
  test("the logo is shown only when it is this team's own Studio asset", async () => {
    // The team's own logo: it is served from Studio, never hotlinked.
    const own = await readTeamBrand(poolWith({ primary: `/api/teams/${TEAM}/brand-logo?v=1-aaaaaaaa` }), TEAM);
    expect(own?.logoUrl).toBe(`/api/teams/${TEAM}/brand-logo?v=1-aaaaaaaa`);

    // Another team's logo: the browser would fetch a stranger's asset.
    const foreign = await readTeamBrand(
      poolWith({ primary: `/api/teams/${OTHER_TEAM}/brand-logo?v=1-aaaaaaaa` }),
      TEAM,
    );
    expect(foreign?.logoUrl).toBeNull();

    // A site on the internet: the browser would hotlink it, and the visitor
    // would go with it.
    const external = await readTeamBrand(poolWith({ primary: "https://cdn.example.com/logo.png" }), TEAM);
    expect(external?.logoUrl).toBeNull();

    // A row without a logo.
    const withoutLogo = await readTeamBrand(poolWith({}), TEAM);
    expect(withoutLogo?.logoUrl).toBeNull();

    // The rest of the brand is never lost to the logo rule.
    expect(own?.name).toBe("Saved Roastery");
    expect(own?.colors).toEqual(["#b45309", "#1c1917"]);
    expect(own?.tagline).toBe("Quiet and warm");
  });
});
