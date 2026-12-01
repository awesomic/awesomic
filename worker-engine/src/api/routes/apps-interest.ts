import type Redis from "ioredis";
import { type AppInterestStore, interestToolkit } from "@/apps/app-interest-store.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { incrementFixedWindow } from "@/shared/redis-rate-limit.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { jsonResponse, readJsonBody } from "../utils.ts";

/**
 * "Notify me" on apps we can't connect yet (Apps → All apps → Coming soon, and
 * the no-results card). `POST {toolkit}` records the caller's tap, idempotent;
 * `GET ?toolkits=a,b` returns per app how many people asked and whether the
 * caller did ("312 people asked"). Signed in; 404 without Composio like every
 * other apps route.
 */

export const APPS_INTEREST_PATH = "/apps/interest";

const MAX_TOOLKITS_PER_READ = 50;
/** Taps per person per hour: plenty for a person, useless for stuffing counts. */
const INTEREST_TAPS_PER_HOUR = 60;

interface AppsInterestDeps {
  enabled: boolean;
  redis: Redis;
  interest: AppInterestStore;
}

export function createAppsInterestHandlers(deps: AppsInterestDeps) {
  const requireEnabled = () => {
    if (!deps.enabled) throw new NotFoundError("route", APPS_INTEREST_PATH);
  };
  return {
    async record(req: Request, ctx: AuthContext): Promise<Response> {
      requireEnabled();
      const body = await readJsonBody(req);
      const toolkit = interestToolkit(body.toolkit);
      if (!toolkit) throw new ValidationError("toolkit must name an app");
      const taps = await incrementFixedWindow(deps.redis, `apps:interest:${ctx.userId}`, 60 * 60);
      if (taps > INTEREST_TAPS_PER_HOUR) return jsonResponse({ error: "rate_limited" }, 429);
      return jsonResponse(await deps.interest.record(ctx.userId, toolkit));
    },

    async read(req: Request, ctx: AuthContext): Promise<Response> {
      requireEnabled();
      const raw = new URL(req.url).searchParams.get("toolkits") ?? "";
      const toolkits = raw
        .split(",")
        .map(interestToolkit)
        .filter((toolkit): toolkit is string => toolkit !== null);
      if (toolkits.length > MAX_TOOLKITS_PER_READ) {
        throw new ValidationError(`at most ${MAX_TOOLKITS_PER_READ} toolkits at a time`);
      }
      return jsonResponse({ interest: await deps.interest.read(ctx.userId, toolkits) });
    },
  };
}

export type AppsInterestHandlers = ReturnType<typeof createAppsInterestHandlers>;
