/**
 * The brief planner's brand lifecycle (AWE-244).
 *
 * Three rules live here:
 *   - the lookup runs in the background, under its own modest concurrency, so
 *     the planner never waits for a website and a burst of clients never
 *     starts a browser per request;
 *   - the brand lands in the plan's brand column and nowhere else, so an
 *     answer the client just gave is never overwritten by a lookup that
 *     finishes late;
 *   - a team's brand is written once and never overwritten.
 */

import { type BrandCrawlGate, lookupBrand } from "@/agent/brief-planner/brand-lookup.ts";
import { readTeamBrand, saveTeamBrand } from "@/agent/brief-planner/team-brand.ts";
import { deleteBrandLogo, storeBrandLogo } from "@/api/routes/brand-logo.ts";
import type { PgPool } from "@/db/pool.ts";
import { landBriefBrandLookup, saveBriefBrand } from "@/modules/planner/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { BrandFacts } from "@/shared/types/brief-plan.ts";
import { parseTeamBrandLogoVersion } from "@/storage/keys.ts";

const log = createLogger("brief-planner");

/**
 * How many brand crawls may run at once: a crawl owns its own Chromium, so,
 * like the import crawl worker, the lookup keeps a modest cap.
 */
const MAX_CONCURRENT_BRAND_CRAWLS = 2;

/**
 * Runs `task` once fewer than `limit` crawls are running. A finished crawl
 * hands its slot straight to the next waiter, so the cap is never exceeded
 * while a waiter is being woken.
 *
 * The gate wraps the crawl itself (`lookupBrand`'s `gate`), not the lookup: a
 * lookup that hit its time box returns, but its crawl keeps the slot until
 * the crawl's own promise settles.
 */
function createCrawlGate(limit: number): BrandCrawlGate {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

interface BrandServiceDeps {
  /** The lookup. Injected in tests; the default crawls. */
  lookupBrand?: typeof lookupBrand;
  /** Stores the logo the lookup found as a team asset. Injected in tests. */
  storeBrandLogo?: typeof storeBrandLogo;
}

/** What the client asked for: a website, on a plan, for a team. */
interface BrandLookupRequest {
  taskId: string;
  teamId: string | null;
  url: string;
}

export function createBrandService(pool: PgPool, deps: BrandServiceDeps = {}) {
  const lookupBrandFn = deps.lookupBrand ?? lookupBrand;
  const storeBrandLogoFn = deps.storeBrandLogo ?? storeBrandLogo;
  const runGated = createCrawlGate(MAX_CONCURRENT_BRAND_CRAWLS);

  /** The brand the team already has, or null when the team has none. */
  async function readSavedBrand(teamId: string | null): Promise<BrandFacts | null> {
    return teamId ? readTeamBrand(pool, teamId) : null;
  }

  /**
   * Starts the lookup in the background.
   *
   * Nothing waits for it: the plan already says `looking`, the next question
   * is asked at once, and the build goes through with whatever the plan knows.
   */
  function startLookup(request: BrandLookupRequest): void {
    void runLookup(request).catch((error) => {
      // A brand is best-effort: it must never take the worker down.
      log.warn("the brand lookup could not be written", {
        task_id: request.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async function runLookup(request: BrandLookupRequest): Promise<void> {
    try {
      const outcome = await lookupBrandFn(request.url, { gate: runGated });
      if (!outcome.found) {
        await landBriefBrandLookup(pool, request.taskId, request.url, {
          status: "not_found",
          facts: null,
          reason: outcome.reason,
        });
        return;
      }
      let logoUrl: string | null = null;
      if (outcome.lookup.logo && request.teamId) {
        try {
          logoUrl = await storeBrandLogoFn(request.teamId, outcome.lookup.logo);
        } catch (error) {
          // A logo that cannot be stored is not a failed lookup: the brand
          // without a logo is still the brand.
          log.warn("the brand logo could not be stored", {
            task_id: request.taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const newVersion = request.teamId && logoUrl ? parseTeamBrandLogoVersion(request.teamId, logoUrl) : null;
      let landed = false;
      try {
        landed = await landBriefBrandLookup(pool, request.taskId, request.url, {
          status: "found",
          facts: { ...outcome.lookup.facts, logoUrl },
          reason: null,
        });
      } finally {
        // A result that did not land (the write failed, or another lookup or a
        // confirm answered first) leaves its logo unserved: it goes. A logo
        // already on the plan is never touched here.
        if (!landed && newVersion) await deleteBrandLogo(request.teamId as string, newVersion);
      }
    } catch (error) {
      log.warn("the brand lookup failed", {
        task_id: request.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      await landBriefBrandLookup(pool, request.taskId, request.url, {
        status: "not_found",
        facts: null,
        reason: "error",
      });
    }
  }

  /**
   * Confirms the brand the lookup found: it becomes the team's brand, once.
   *
   * A team that already has a brand keeps it — the caller is told, so the
   * card can ask instead of overwriting. The plan then carries the team's own
   * brand, so the card shows what the team actually has.
   */
  async function confirm(request: {
    taskId: string;
    teamId: string;
    facts: BrandFacts;
  }): Promise<"saved" | "existing"> {
    // A team's brand is never replaced: the write is refused when the team
    // already has one, so the logo the team has stays and is never deleted.
    const saved = await saveTeamBrand(pool, request.teamId, request.facts);
    const facts = saved ? request.facts : await readTeamBrand(pool, request.teamId);
    if (facts) await saveBriefBrand(pool, request.taskId, { status: "saved", facts, reason: null });
    return saved ? "saved" : "existing";
  }

  return { readSavedBrand, startLookup, confirm };
}
