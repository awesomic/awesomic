import type { PgPool } from "@/db/pool.ts";
import type { EmailSender } from "@/email/email-sender.ts";
import { composeSafetyStage, type SafetyFetch } from "@/safety-screen/dream-safety-stage.ts";
import { createLogger } from "@/shared/logger.ts";
import { onServerProviderKeyChange, serverProviderKey } from "@/shared/server-provider-keys.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createMemoryRefreshDaemon, type MemoryRefreshDaemon } from "./memory-refresh-daemon.ts";
import { createAnthropicMemoryRefreshProvider } from "./memory-refresh-provider.ts";
import { createMemoryRefreshService } from "./memory-refresh-service.ts";

const log = createLogger("memory-refresh-composition");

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

type MemoryRefreshCompositionInput = Parameters<typeof createMemoryRefreshComposition>[0];

/**
 * The worker's dream, recomposed whenever the Anthropic or OpenAI key changes (an
 * admin saves or removes one in Settings), so neither half waits for a restart.
 * Started and stopped like the daemon itself; with no key it idles until one arrives.
 */
export function createKeyAwareMemoryRefreshComposition(
  input: Omit<MemoryRefreshCompositionInput, "anthropicApiKey" | "openAiApiKey">,
  keys: {
    anthropicApiKey: () => string | undefined;
    openAiApiKey: () => string | undefined;
    onChange: (listener: () => void) => () => void;
  } = {
    anthropicApiKey: () => serverProviderKey("anthropic"),
    openAiApiKey: () => serverProviderKey("openai"),
    onChange: (listener) => onServerProviderKeyChange(listener),
  },
): MemoryRefreshDaemon & { composed(): boolean } {
  let composedFor = { anthropic: keys.anthropicApiKey(), openai: keys.openAiApiKey() };
  let current = createMemoryRefreshComposition({
    ...input,
    anthropicApiKey: composedFor.anthropic,
    openAiApiKey: composedFor.openai,
  });
  let started = false;
  let unsubscribe: (() => void) | null = null;
  // Swaps run one at a time; stop waits for the last one.
  let swapping: Promise<void> = Promise.resolve();

  function recompose(): void {
    const next = { anthropic: keys.anthropicApiKey(), openai: keys.openAiApiKey() };
    if (next.anthropic === composedFor.anthropic && next.openai === composedFor.openai) return;
    composedFor = next;
    swapping = swapping.then(async () => {
      if (!started) return;
      const previous = current;
      current = null;
      try {
        await previous?.stop();
      } catch (error) {
        log.warn("dream stop before recompose failed", {
          error_name: error instanceof Error ? error.name : "NonError",
        });
      }
      if (!started) return;
      current = createMemoryRefreshComposition({
        ...input,
        anthropicApiKey: composedFor.anthropic,
        openAiApiKey: composedFor.openai,
      });
      current?.start();
      log.info("dream recomposed after a provider key change", { running: current !== null });
    });
  }

  return {
    composed: () => current !== null,
    tick: () => current?.tick() ?? Promise.resolve(),
    start() {
      if (started) return;
      started = true;
      unsubscribe = keys.onChange(recompose);
      // A key saved between boot and start is picked up here.
      const before = composedFor;
      recompose();
      if (composedFor === before) current?.start();
    },
    async stop() {
      started = false;
      unsubscribe?.();
      unsubscribe = null;
      await swapping;
      await current?.stop();
    },
  };
}
