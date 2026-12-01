import type { PgPool } from "@/db/pool.ts";
import type { EmailSender } from "@/email/email-sender.ts";
import { composeSafetyStage, type SafetyFetch } from "@/safety-screen/dream-safety-stage.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createMemoryRefreshDaemon, type MemoryRefreshDaemon } from "./memory-refresh-daemon.ts";
import { createAnthropicMemoryRefreshProvider } from "./memory-refresh-provider.ts";
import { createMemoryRefreshService } from "./memory-refresh-service.ts";

/**
 * Production owner for the dream: the daily Personal Memory refresh (Anthropic
 * key) and its protected safety stage (OpenAI key). Either half runs alone.
 */
export function createMemoryRefreshComposition(input: {
  pool: PgPool;
  anthropicApiKey: string | null | undefined;
  openAiApiKey?: string | null;
  /** Defaults to SAFETY_SCREEN_DEFAULT_MODEL (gpt-6-luna). */
  safetyScreenModel?: string | null;
  /** Defaults to SAFETY_INVESTIGATOR_DEFAULT_MODEL (gpt-6.1-sol). */
  safetyInvestigatorModel?: string | null;
  storage?: Pick<StorageDriver, "getStream"> | null;
  emailSender?: EmailSender | null;
  appOrigin?: string | null;
  fetchImpl?: SafetyFetch;
}): MemoryRefreshDaemon | null {
  const service = input.anthropicApiKey
    ? createMemoryRefreshService(input.pool, {
        distiller: createAnthropicMemoryRefreshProvider({ apiKey: input.anthropicApiKey }),
      })
    : undefined;
  const safety = composeSafetyStage({
    pool: input.pool,
    openAiApiKey: input.openAiApiKey,
    screenModel: input.safetyScreenModel,
    investigatorModel: input.safetyInvestigatorModel,
    storage: input.storage ?? null,
    emailSender: input.emailSender ?? null,
    appOrigin: input.appOrigin ?? null,
    fetchImpl: input.fetchImpl,
  });
  if (!service && !safety) return null;
  return createMemoryRefreshDaemon({ service, safety });
}
