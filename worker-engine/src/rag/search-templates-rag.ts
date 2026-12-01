/**
 * Shared `search_templates_rag` orchestration: reserve (rate-limit) → embed →
 * retrieve (vector cosine) → finalize. Extracted from mcp-templates-rag.ts so the
 * in-process MCP tool AND the host broker endpoint (which serves the in-sandbox
 * agent, see sandbox/proxy/templates-rag.ts) share the SAME logic — including the
 * load-bearing finalize-on-every-path invariant (a reserved row left unfinalized
 * silently counts toward the next call's rate-limit cap).
 */

import type { PgPool } from "../db/pool.ts";
import type { EmbedResolvedConfig } from "../lib/embeddings.ts";
import { embedText as defaultEmbedText } from "../lib/embeddings.ts";
import { finalizeCall as defaultFinalizeCall, reserveCall as defaultReserveCall } from "./calls-store.ts";
import { retrieveTemplates as defaultRetrieveTemplates, type RagMatch } from "./retrieve.ts";

/** Hard caps mirrored from the MCP tool schema — enforced again here so the host
 *  broker can't be driven past them by a compromised sandbox (parse-at-boundary). */
export const TEMPLATES_RAG_MAX_QUERY_LEN = 2000;
export const TEMPLATES_RAG_MAX_K = 5;
const TEMPLATES_RAG_DEFAULT_K = 3;
const TEMPLATES_RAG_DEFAULT_MIN_SIMILARITY = 0.78;

export interface TemplatesRagDeps {
  pool: PgPool;
  /** Null when the worker has no OPENROUTER_API_KEY: every search answers `embedding_unavailable`. */
  embedConfig: EmbedResolvedConfig | null;
  // Primitives are injectable for unit tests; production callers omit them and
  // get the real DB/embedding implementations (no module mocking — that pollutes
  // the whole bun-test process, AGENTS §4 #7-adjacent).
  reserveCall?: typeof defaultReserveCall;
  embedText?: typeof defaultEmbedText;
  retrieveTemplates?: typeof defaultRetrieveTemplates;
  finalizeCall?: typeof defaultFinalizeCall;
}

export interface TemplatesRagParams {
  runId: string;
  phase: string;
  role: string;
  query: string;
  k?: number;
  minSimilarity?: number;
  kinds?: string[];
}

export interface TemplatesRagOutcome {
  /** The exact JSON payload returned to the agent (success or structured error). */
  payload: Record<string, unknown>;
  isError: boolean;
}

function embedFailureStatus(err: unknown): "embedding_unavailable" | "timeout" {
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "embedding_unavailable";
}

function toResult(match: RagMatch) {
  return {
    source: match.source,
    source_id: match.sourceId,
    title: match.title,
    kind: match.kind,
    tags: match.tags,
    similarity: match.similarity,
    content: match.descriptor,
  };
}

export async function searchTemplatesRag(
  deps: TemplatesRagDeps,
  params: TemplatesRagParams,
): Promise<TemplatesRagOutcome> {
  const { pool, embedConfig } = deps;
  if (!embedConfig) {
    return {
      payload: {
        query: params.query,
        results: [],
        error: "embedding_unavailable",
        message: "Template search is off: this server has no OPENROUTER_API_KEY.",
      },
      isError: true,
    };
  }
  const reserveCall = deps.reserveCall ?? defaultReserveCall;
  const embedText = deps.embedText ?? defaultEmbedText;
  const retrieveTemplates = deps.retrieveTemplates ?? defaultRetrieveTemplates;
  const finalizeCall = deps.finalizeCall ?? defaultFinalizeCall;
  const k = Math.max(1, Math.min(params.k ?? TEMPLATES_RAG_DEFAULT_K, TEMPLATES_RAG_MAX_K));
  const minSimilarity = params.minSimilarity ?? TEMPLATES_RAG_DEFAULT_MIN_SIMILARITY;

  // Rate-limit + log: atomic INSERT-with-count via advisory lock (cap 2 per run/role).
  const callId = await reserveCall(pool, {
    runId: params.runId,
    role: params.role,
    phase: params.phase,
    query: params.query,
  });
  if (callId === null) {
    return {
      payload: {
        query: params.query,
        results: [],
        error: "rate_limited",
        message: "search_templates_rag rate-limit: 2 successful calls per role per run.",
      },
      isError: true,
    };
  }

  let queryVector: number[];
  try {
    queryVector = await embedText(params.query, embedConfig);
  } catch (err) {
    await finalizeCall(pool, callId, embedFailureStatus(err), []);
    return {
      payload: {
        query: params.query,
        results: [],
        error: "embedding_unavailable",
        message: `Embedding API failed: ${(err as Error).message}`,
      },
      isError: true,
    };
  }

  // Any throw from retrieveTemplates MUST finalize the reserved row, else it stays
  // at status='ok' with no completed_at and silently rate-limits the next retry.
  let matches: RagMatch[];
  try {
    matches = await retrieveTemplates(pool, queryVector, {
      embedModel: embedConfig.model,
      embedDim: embedConfig.dimensions,
      minSimilarity,
      k,
      kinds: params.kinds,
    });
  } catch (err) {
    await finalizeCall(pool, callId, "embedding_unavailable", []);
    return {
      payload: {
        query: params.query,
        results: [],
        error: "embedding_unavailable",
        message: `Template retrieval failed: ${(err as Error).message}`,
      },
      isError: true,
    };
  }

  await finalizeCall(
    pool,
    callId,
    matches.length === 0 ? "empty" : "ok",
    matches.map((m) => ({ slug: m.sourceId, similarity: m.similarity })),
  );

  return {
    payload: { query: params.query, results: matches.map(toResult) },
    isError: false,
  };
}
