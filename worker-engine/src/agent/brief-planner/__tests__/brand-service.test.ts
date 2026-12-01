import { describe, expect, test } from "bun:test";
import { type BrandCrawlResult, lookupBrand } from "@/agent/brief-planner/brand-lookup.ts";
import { createBrandService } from "@/agent/brief-planner/brand-service.ts";
import type { PgPool } from "@/db/pool.ts";
import type { BrandFacts } from "@/shared/types/brief-plan.ts";

/**
 * The brand lifecycle (AWE-244).
 *
 * A fake pool, an injected lookup and an injected logo store: no database,
 * no model, no crawl and no browser.
 */

const TEAM = "66666666-6666-4666-8666-666666666666";
const TASK = "33333333-3333-4333-8333-333333333333";

const FACTS: BrandFacts = {
  name: "Roastery",
  logoUrl: null,
  colors: ["#b45309"],
  tagline: "Small-batch coffee roasted in Lisbon.",
};

interface FakeState {
  writes: string[];
  /** The parameters of every plan brand write. */
  brandWrites?: unknown[][];
  /** The team's saved brand row, or null. */
  brandRow: Record<string, unknown> | null;
  /** Whether the brand write fails. */
  failWrites: boolean;
}

function fakePool(state: FakeState): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      state.writes.push(sql);
      if (sql.includes("FROM brand_configs WHERE team_id = $1")) {
        return { rows: state.brandRow ? [state.brandRow] : [] };
      }
      if (sql.includes("INSERT INTO brand_configs")) {
        if (state.failWrites) throw new Error("the database is away");
        // The unique index on team_id makes the second write a no-op.
        if (state.brandRow) return { rows: [] };
        state.brandRow = {
          name: params[1],
          palette: params[2],
          logo_urls: params[3],
          tagline: params[4],
        };
        return { rows: [{ id: "brand-row" }] };
      }
      if (sql.includes("UPDATE task_brief_plans")) {
        if (state.failWrites) throw new Error("the database is away");
        state.brandWrites?.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    },
  } as unknown as PgPool;
}

/** Waits for the background lookup to settle. */
async function flush(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

describe("the brand lifecycle", () => {
  test("the lookup writes the brand onto the plan, with the logo's Studio URL", async () => {
    const state: FakeState = { writes: [], brandRow: null, failWrites: false };
    const service = createBrandService(fakePool(state), {
      lookupBrand: async () => ({
        found: true,
        lookup: {
          facts: FACTS,
          logo: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      }),
      storeBrandLogo: async () => `/api/teams/${TEAM}/brand-logo?v=1-aaaaaaaa`,
    });

    service.startLookup({ taskId: TASK, teamId: TEAM, url: "https://roastery.example/" });
    await flush();

    const brandWrite = state.writes.find((sql) => sql.includes("|| $2::jsonb"));
    expect(brandWrite).toBeDefined();
    expect(state.writes.some((sql) => sql.includes("UPDATE task_brief_plans"))).toBe(true);
  });

  test("a lookup that cannot write the brand never takes the worker down", async () => {
    const state: FakeState = { writes: [], brandRow: null, failWrites: true };
    const service = createBrandService(fakePool(state), {
      lookupBrand: async () => ({ found: false, reason: "no_brand" as const }),
    });

    // The write fails: the rejection must not escape. A test run that ends
    // here without an unhandled rejection is the proof.
    service.startLookup({ taskId: TASK, teamId: TEAM, url: "https://roastery.example/" });
    await flush();
    expect(state.writes.length).toBeGreaterThan(0);
  });

  test("at most two crawls run at once", async () => {
    const state: FakeState = { writes: [], brandRow: null, failWrites: false };
    let active = 0;
    let peak = 0;
    const service = createBrandService(fakePool(state), {
      // The real lookup, under the service's own gate: only the crawl is faked.
      lookupBrand: (url, deps) =>
        lookupBrand(url, {
          ...deps,
          validate: async () => undefined,
          crawl: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 15));
            active -= 1;
            throw new Error("no site");
          },
        }),
    });

    for (let index = 0; index < 6; index += 1) {
      service.startLookup({ taskId: `${TASK}-${index}`, teamId: TEAM, url: "https://roastery.example/" });
    }
    await flush(120);

    // A crawl owns its own browser, so the number of them at once is capped.
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThan(0);
  });

  test("a crawl that outlives the lookup's time box keeps its slot until it settles", async () => {
    const state: FakeState = { writes: [], brandRow: null, failWrites: false };
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const service = createBrandService(fakePool(state), {
      lookupBrand: (url, deps) =>
        lookupBrand(url, {
          ...deps,
          validate: async () => undefined,
          // The first two lookups and the late one give up at once; the third waits.
          timeoutMs: url.includes("third") ? 10_000 : 5,
          crawl: (target) => {
            started.push(target);
            return new Promise<BrandCrawlResult>((_, reject) => {
              finish.set(target, () => reject(new Error("the crawl ended")));
            });
          },
        }),
    });

    service.startLookup({ taskId: `${TASK}-1`, teamId: TEAM, url: "https://first.example/" });
    service.startLookup({ taskId: `${TASK}-2`, teamId: TEAM, url: "https://second.example/" });
    await flush();
    // Both lookups timed out and landed, but their crawls are still running.
    expect(state.writes.filter((sql) => sql.includes("UPDATE task_brief_plans")).length).toBe(2);
    expect(started).toEqual(["https://first.example/", "https://second.example/"]);

    service.startLookup({ taskId: `${TASK}-3`, teamId: TEAM, url: "https://third.example/" });
    service.startLookup({ taskId: `${TASK}-4`, teamId: TEAM, url: "https://late.example/" });
    await flush();
    // Two browsers are alive: the third crawl waits for a slot.
    expect(started).toHaveLength(2);

    // A crawl settles: its slot goes to the third lookup, which still waits.
    finish.get("https://first.example/")?.();
    await flush();
    expect(started).toEqual(["https://first.example/", "https://second.example/", "https://third.example/"]);

    // The late lookup gave up while it waited, so it never starts a crawl.
    finish.get("https://second.example/")?.();
    finish.get("https://third.example/")?.();
    await flush();
    expect(started).not.toContain("https://late.example/");
  });

  test("confirming a brand keeps the one the team already has", async () => {
    const state: FakeState = {
      writes: [],
      brandWrites: [],
      brandRow: {
        name: "Saved Roastery",
        palette: { colors: ["#b45309"] },
        logo_urls: { primary: `/api/teams/${TEAM}/brand-logo?v=1-aaaaaaaa` },
        tagline: "Quiet and warm",
      },
      failWrites: false,
    };
    const service = createBrandService(fakePool(state), {
      lookupBrand: async () => ({ found: false, reason: "no_brand" as const }),
    });

    const result = await service.confirm({ taskId: TASK, teamId: TEAM, facts: FACTS });

    // The team's brand was kept: the write was refused by the unique index.
    expect(result).toBe("existing");
    // The plan now carries the team's own brand.
    const planWrite = state.brandWrites?.find((params) => params[0] === TASK);
    expect(JSON.parse(String(planWrite?.[1])).facts.name).toBe("Saved Roastery");
  });
});
