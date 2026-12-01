import type Redis from "ioredis";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import type { PgPool } from "@/db/pool.ts";
import { createProviderSubscriptionComposition } from "./provider-subscription-composition.ts";
import { createUserGithubConnectionRoutes } from "./routes/user-github-connection.ts";

/**
 * Accounts a user connects for themselves — personal Claude/Codex subscriptions
 * and their own GitHub connection — built in one place, beside the route family
 * `server-route-personal-connection-entries.ts` mounts. `routeScope` is spread
 * into the server's route scope; `shutdown` releases the subscription flows.
 */
export function createPersonalConnectionComposition(
  deps: {
    pool: PgPool;
    redis: Redis;
    agentInterruptRegistry?: AgentInterruptRegistry;
  } & Pick<NonNullable<Parameters<typeof createProviderSubscriptionComposition>[3]>, "acquireHostProviderAuthLease">,
) {
  const providerSubscription = createProviderSubscriptionComposition(
    deps.pool,
    deps.redis,
    deps.agentInterruptRegistry,
    deps.acquireHostProviderAuthLease ? { acquireHostProviderAuthLease: deps.acquireHostProviderAuthLease } : {},
  );
  return {
    routeScope: {
      providerSubscriptionRoutes: providerSubscription.routes,
      githubConnectionRoutes: createUserGithubConnectionRoutes(deps.pool, deps.redis),
    },
    shutdown: () => providerSubscription.shutdown(),
  };
}
