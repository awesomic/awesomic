import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import type { BrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { RedisSlidingWindowRateLimiter } from "@/sandbox/proxy/rate-limit.ts";
import type { WorkerConfig } from "@/shared/config.ts";
import { APPS_RATE_LIMITS, type AppsRuntime, type QuotaVerdictReader } from "./apps-service.ts";
import { createComposioToolRouter } from "./composio-tool-router.ts";

type AppsRuntimeConfig = Pick<
  WorkerConfig,
  "composioApiKey" | "composioBaseUrl" | "composioCallSurchargeUsd" | "publicAppUrl"
>;

/**
 * The host-side runtime behind every turn's `apps` server — built once per
 * process (API server for the sandbox broker, worker for the in-process host
 * lane), or null when Composio is not configured (no key → no apps server).
 */
export function createConfiguredAppsRuntime(deps: {
  pool: PgPool;
  redis: Redis;
  ledger: BrokeredMediaLedger;
  config: Partial<AppsRuntimeConfig>;
  readQuotaVerdict?: QuotaVerdictReader;
}): AppsRuntime | null {
  const { config } = deps;
  if (!config.composioApiKey || !config.composioBaseUrl) return null;
  return {
    pool: deps.pool,
    redis: deps.redis,
    router: createComposioToolRouter({ apiKey: config.composioApiKey, baseUrl: config.composioBaseUrl }),
    ledger: deps.ledger,
    readQuotaVerdict: deps.readQuotaVerdict,
    // Fail closed: every app call is a paid action, and without Redis nothing else bounds a loop of them.
    limiters: {
      chat: new RedisSlidingWindowRateLimiter(deps.redis, APPS_RATE_LIMITS.chat, Date.now, "refuse"),
      user: new RedisSlidingWindowRateLimiter(deps.redis, APPS_RATE_LIMITS.user, Date.now, "refuse"),
      team: new RedisSlidingWindowRateLimiter(deps.redis, APPS_RATE_LIMITS.team, Date.now, "refuse"),
    },
    surchargeUsd: config.composioCallSurchargeUsd ?? 0,
    appsPageUrl: `${(config.publicAppUrl ?? "http://localhost:5173").replace(/\/+$/, "")}/apps`,
    quotaCache: new Map(),
  };
}
