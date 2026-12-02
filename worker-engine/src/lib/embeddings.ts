/**
 * OpenRouter embedding client (Feature 16, Reqs 1.6, 4.6).
 *
 * Posts to OpenRouter's OpenAI-compatible /api/v1/embeddings endpoint with
 * `dimensions=1536` so the returned vector is index-compatible with the
 * pgvector HNSW index in migration 063 (vector(1536)). The native
 * text-embedding-3-large output is 3072d; pgvector indexes hard-cap at
 * 2000d, so Matryoshka truncation is a hard requirement, not an optimization.
 *
 * Honours an optional AbortSignal for callers that want to enforce a timeout
 * (the orchestrator's `template_match` step uses AbortSignal.timeout(2000)
 * per Req 4.6). Failures bubble up as Errors with stable .name values
 * (`TimeoutError` from AbortSignal, `EmbeddingApiError` otherwise) so callers
 * can map to `rag_template_calls.status` without parsing messages.
 */

import { z } from "zod/v4";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIMEOUT_MS = 2000;

/** OpenAI-compatible response shape for /embeddings. */
const embeddingResponseSchema = z.object({
  data: z
    .array(
      z.object({
        embedding: z.array(z.number()),
        index: z.number().optional(),
      }),
    )
    .min(1),
  model: z.string().optional(),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});

export interface EmbedOptions {
  /** Optional cancellation. The orchestrator passes `AbortSignal.timeout(2000)`. */
  signal?: AbortSignal;
  /** Override the default base URL (test harness only). */
  baseUrl?: string;
  /** Override the configured model (test harness only). */
  model?: string;
  /** Override the configured dimension (test harness only). */
  dimensions?: number;
  /** Override the configured API key (test harness only). */
  apiKey?: string;
}

export interface EmbedResolvedConfig {
  /** Model name, e.g. 'openai/text-embedding-3-large'. Required. */
  model: string;
  /** Output dimension via Matryoshka. Required. */
  dimensions: number;
  /** OpenRouter API key. Required. */
  apiKey: string;
  /**
   * Per-call timeout (ms) used when the caller doesn't supply `opts.signal`.
   * Without this, ingest scripts and MCP servers (callers that don't have an
   * AbortSignal in scope) would hang indefinitely on a slow upstream.
   * Defaults to 2000ms — same ceiling as Req 4.6 SLO.
   */
  timeoutMs?: number;
}

export class EmbeddingApiError extends Error {
  override readonly name = "EmbeddingApiError";
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * Embed a single text string. Returns the raw float[] vector — caller
 * is responsible for storing it via the pgvector cast (`$1::vector`).
 *
 * Caller MUST resolve the model/dimensions/apiKey from `WorkerConfig` and
 * pass them in via opts (or fall back to env reading via `resolveEmbedConfig`
 * below) — this module deliberately does NOT call `loadConfig()` so it
 * stays import-cheap for test harnesses.
 */
export async function embedText(text: string, config: EmbedResolvedConfig, opts: EmbedOptions = {}): Promise<number[]> {
  if (typeof text !== "string" || text.length === 0) {
    throw new EmbeddingApiError("embedText: text must be a non-empty string");
  }

  const baseUrl = opts.baseUrl ?? OPENROUTER_BASE_URL;
  const model = opts.model ?? config.model;
  const dimensions = opts.dimensions ?? config.dimensions;
  const apiKey = opts.apiKey ?? config.apiKey;
  // Default timeout: callers without an AbortSignal in scope (ingest CLI,
  // CRON jobs, MCP servers spawned per run) would otherwise hang
  // indefinitely on a slow upstream. Falls back to 2000ms — same ceiling
  // as Req 4.6 SLO. Caller-provided opts.signal always wins so the
  // orchestrator's own AbortSignal.timeout(2000) keeps working.
  const signal = opts.signal ?? AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const res = await fetch(`${baseUrl}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, input: text, dimensions }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new EmbeddingApiError(`OpenRouter embeddings ${res.status}: ${body.slice(0, 200)}`, res.status);
  }

  const json: unknown = await res.json();
  const parsed = embeddingResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new EmbeddingApiError(
      `OpenRouter embeddings response shape invalid: ${parsed.error.issues
        .map((i) => i.path.join(".") || "<root>")
        .join(", ")}`,
    );
  }

  const vec = parsed.data.data[0]?.embedding;
  if (!vec || vec.length === 0) {
    throw new EmbeddingApiError("OpenRouter embeddings response missing data[0].embedding");
  }
  if (vec.length !== dimensions) {
    throw new EmbeddingApiError(
      `OpenRouter returned ${vec.length}d vector; expected ${dimensions}d (check Matryoshka dim support)`,
    );
  }
  return vec;
}

/**
 * Resolve embed config from env. Used by callers that don't already hold
 * a `WorkerConfig` (e.g. CLI ingest scripts, MCP servers spawned per run).
 * Throws if any required env var is missing — fail-fast at boot.
 */
export function resolveEmbedConfig(): EmbedResolvedConfig {
  const apiKey = serverProviderKey("openrouter");
  if (!apiKey) {
    throw new EmbeddingApiError("OPENROUTER_API_KEY is required for embedText");
  }
  return {
    model: process.env.RAG_EMBED_MODEL ?? "openai/text-embedding-3-large",
    dimensions: Number(process.env.RAG_EMBED_DIM ?? "1536"),
    apiKey,
    timeoutMs: Number(process.env.RAG_EMBED_TIMEOUT_MS ?? String(DEFAULT_TIMEOUT_MS)),
  };
}

/**
 * `resolveEmbedConfig()`, or null when the server has no OpenRouter key (env or
 * saved in Settings; a self-host install without the optional key): embedding features turn off
 * instead of failing worker boot.
 */
export function resolveOptionalEmbedConfig(): EmbedResolvedConfig | null {
  return serverProviderKey("openrouter") ? resolveEmbedConfig() : null;
}
