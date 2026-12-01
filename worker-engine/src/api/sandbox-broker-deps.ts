// worker-engine/src/api/sandbox-broker-deps.ts
//
// Construction of the sbx_ (Vercel-sandbox / thin) and brokered-media proxy
// dependencies, lifted out of server.ts so that hot file stays under the
// large-file rule and this money-path wiring is unit-testable on its own. Every
// sbx_ accounting/admission pieces are gated on `sandboxBrokerEnabled`: off,
// the recorder and provider-admission are both `undefined`, so a non-sandbox
// deployment sees byte-for-byte the prior behavior. The env-derived anthropic
// body-size cap stays opt-in, and the media policy/ledger wiring is
// deployment-independent.

import { join } from "node:path";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createBrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import type { ObserveBrokeredMediaSpend } from "@/sandbox/proxy/handler.ts";
import { createOpenAiUpstreamResolver } from "@/sandbox/proxy/managed-codex-upstream.ts";
import { createMediaRequestReplayStore } from "@/sandbox/proxy/media-request-replay.ts";
import {
  createOpenRouterImageAdmissionHook,
  createOpenRouterMediaPolicyResolver,
  type ReadMediaPayerQuota,
} from "@/sandbox/proxy/openrouter-image-admission.ts";
import {
  createSandboxLlmUsageRecorder,
  createSessionTeamResolver,
} from "@/sandbox/proxy/sandbox-llm-usage-recorder.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import {
  configuredOpenRouterImageModelIds,
  configuredOpenRouterVideoModelIds,
} from "@/tools/imagegen/model-catalog.ts";

export interface SandboxBrokerDepsInput {
  pool: Pool;
  redis: Redis;
  /** Vercel-sandbox broker active — gates the sbx_ accounting/admission pieces. */
  sandboxBrokerEnabled: boolean;
  /** Payer balance at media creation; absent billing refuses paid media creation. */
  checkQuota: ReadMediaPayerQuota | undefined;
  /** Injected for tests; defaults to the process environment. */
  env?: Record<string, string | undefined>;
}

/**
 * Build the sbx_/media broker proxy dependencies. Returns the same local names
 * server.ts destructures, so callers are unchanged.
 */
export function createSandboxBrokerDeps(input: SandboxBrokerDepsInput) {
  const { pool, redis, sandboxBrokerEnabled } = input;
  const env = input.env ?? process.env;

  // sbx_ accounting floor for Vercel-sandbox Anthropic, OpenAI and OpenRouter LLM turns.
  const recordSandboxLlmUsage = sandboxBrokerEnabled
    ? createSandboxLlmUsageRecorder(pool, { resolveTeamId: createSessionTeamResolver(pool) })
    : undefined;

  // H3 anthropic body-size hardening, parsed once at this process boundary.
  // Unset/zero keeps the cap dormant so non-thin deployments are unchanged.
  const anthropicMaxRequestBytes = Number.parseInt(env.SANDBOX_ANTHROPIC_MAX_REQUEST_BYTES ?? "", 10) || 0;

  const openRouterImageModelIds = configuredOpenRouterImageModelIds(env);
  const openRouterVideoModelIds = configuredOpenRouterVideoModelIds(env);
  const resolveOpenRouterMediaPolicy = createOpenRouterMediaPolicyResolver(pool, input.checkQuota, {
    image: openRouterImageModelIds,
    video: openRouterVideoModelIds,
  });
  const admitOpenRouterImageRequest = createOpenRouterImageAdmissionHook();

  // Media billing authority: the broker records what the upstream actually
  // charged this session; the agent worker settles it with the turn's context.
  const brokeredMediaLedger = createBrokeredMediaLedger(redis);
  const observeBrokeredMediaSpend: ObserveBrokeredMediaSpend = ({ sessionId, turnId, charge }) => {
    void brokeredMediaLedger.append({ sessionId, turnId, charge });
  };

  // A paid media result is kept briefly so the sandbox's retry of a response
  // the network dropped is answered without paying upstream again. Every
  // replica mounts the same artifacts volume and Redis, so any replica answers.
  const mediaRequestReplay = createMediaRequestReplayStore({
    redis,
    directory: join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.MEDIA_REQUEST_REPLAY_DIR),
  });

  return {
    resolveOpenAiUpstream: createOpenAiUpstreamResolver(pool),
    recordSandboxLlmUsage,
    anthropicMaxRequestBytes,
    openRouterImageModelIds,
    openRouterVideoModelIds,
    resolveOpenRouterMediaPolicy,
    admitOpenRouterImageRequest,
    observeBrokeredMediaSpend,
    mediaRequestReplay,
  };
}
