// worker-engine/src/sandbox/proxy/templates-rag.ts
//
// Host RPC endpoint that runs `search_templates_rag` on behalf of an in-sandbox
// agent. Unlike the openai/anthropic/openrouter brokers (transparent key-swap
// proxies), this runs a specific host-only operation — DB vector search +
// embedding — and returns the result, so the DB credentials and embedding key
// never enter the microVM. The in-sandbox thin client (mcp-templates-rag-client.ts)
// POSTs the query here with its per-sandbox token.
//
// SECURITY: the rate-limit/telemetry key (run_id, role) is HOST-TRUSTED, never
// taken from the body — `run_id` comes from the run scope signed into the token
// and `role` is fixed to "agent" (the only in-sandbox role). The body supplies
// only the search params (query/k/min_similarity/kinds) + a telemetry `phase`.
import {
  TEMPLATES_RAG_MAX_K,
  TEMPLATES_RAG_MAX_QUERY_LEN,
  type TemplatesRagOutcome,
  type TemplatesRagParams,
} from "@/rag/search-templates-rag.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG, runtimeServerName } from "@/runtime/runtime-wire.ts";
import { createLogger } from "@/shared/logger.ts";
import { recordBroker5xx } from "../metrics.ts";
import {
  runtimeProxySessionIdFromRequest,
  TEMPLATES_RAG_PROXY_PREFIX,
  type VerifyRuntimeProxyToken,
} from "./handler.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import { isSandboxTokenRevoked, validateSandboxTokenWithScope } from "./tokens.ts";

const log = createLogger("templates-rag-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PHASE_LEN = 64;
const MAX_KINDS = 10;
/** The only role an in-sandbox agent runs as; the host forces it so the body can't
 *  pick a different rate-limit bucket (and never "orchestrator", which bypasses). */
const IN_SANDBOX_ROLE = "agent";

export interface TemplatesRagProxyDeps {
  /** Runs the search with the host DB pool + embed config (bound at mount time). */
  search: (params: TemplatesRagParams) => Promise<TemplatesRagOutcome>;
  /** Per-sandbox rate limiter; defaults to the shared broker limiter. */
  rateLimiter?: ProxyRateLimiter;
  /** Verifies `rt_` runtime tokens (DO servers). Absent → `rt_` tokens are 401. */
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
}

/** The body fields a sandbox is allowed to influence — search params + a label. */
export interface TemplatesRagBody {
  query: string;
  phase: string;
  k?: number;
  minSimilarity?: number;
  kinds?: string[];
}

/**
 * Parse + clamp the sandbox-supplied body at the trust boundary (§5 #14). Note:
 * run_id and role are NOT read here — they are host-trusted (token scope + fixed
 * role). A compromised sandbox cannot drive k/query/kinds/phase past their caps.
 */
export function parseTemplatesRagBody(raw: unknown): TemplatesRagBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const query = typeof b.query === "string" ? b.query.trim() : "";
  if (!query || query.length > TEMPLATES_RAG_MAX_QUERY_LEN) return null;
  // phase is a telemetry label only (not a rate-limit key); cap its length.
  const phase = (typeof b.phase === "string" ? b.phase : "agent_turn").slice(0, MAX_PHASE_LEN) || "agent_turn";
  const k =
    typeof b.k === "number" && Number.isFinite(b.k)
      ? Math.max(1, Math.min(Math.floor(b.k), TEMPLATES_RAG_MAX_K))
      : undefined;
  const minSimilarity =
    typeof b.min_similarity === "number" && b.min_similarity >= 0 && b.min_similarity <= 1
      ? b.min_similarity
      : undefined;
  const kinds = Array.isArray(b.kinds)
    ? b.kinds.filter((x): x is string => typeof x === "string").slice(0, MAX_KINDS)
    : undefined;
  return { query, phase, k, minSimilarity, kinds };
}

function json(obj: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export async function handleTemplatesRagProxy(req: Request, deps: TemplatesRagProxyDeps): Promise<Response> {
  // Auth: per-sandbox token (NOT a real secret). Same token as the LLM brokers,
  // but here we also read the host-bound run scope it carries.
  const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
  if (!token) return json({ error: "missing token" }, 401);
  let sandboxName: string;
  let runScope: string;
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    // DB-backed runtime token (persistent DO server): audience-pinned, fails
    // closed on suspend/delete/billing-termination. The host-trusted run scope
    // is the session_id the worker bound at mint time.
    const expectedSessionId = runtimeProxySessionIdFromRequest(req);
    if (!deps.verifyRuntimeToken || !expectedSessionId) return json({ error: "invalid token" }, 401);
    const verified = await deps.verifyRuntimeToken({
      token,
      audience: RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG,
      sessionId: expectedSessionId,
    });
    if (!verified.ok) return json({ error: "invalid token" }, 401);
    sandboxName = runtimeServerName(verified.serverId);
    runScope = verified.sessionId ?? "";
  } else {
    const validated = validateSandboxTokenWithScope(token);
    if (!validated) return json({ error: "invalid token" }, 401);
    if (await isSandboxTokenRevoked(token)) return json({ error: "token revoked" }, 401);
    sandboxName = validated.sandboxName;
    runScope = validated.runScope;
  }
  // The run scope must be a host-set session UUID. An unscoped (LLM-only) token, or
  // a malformed scope, is rejected here — it never reaches the DB ::uuid cast.
  if (!UUID_RE.test(runScope)) return json({ error: "token not scoped to a run" }, 403);

  // Per-sandbox rate limit — shares the broker's account-drain bucket.
  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, runScope));
  if (!decision.allowed) {
    return json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)),
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const parsed = parseTemplatesRagBody(body);
  if (!parsed) return json({ error: "invalid request" }, 400);

  // run_id + role are host-trusted, NOT from the body.
  const params: TemplatesRagParams = {
    runId: runScope,
    role: IN_SANDBOX_ROLE,
    phase: parsed.phase,
    query: parsed.query,
    k: parsed.k,
    minSimilarity: parsed.minSimilarity,
    kinds: parsed.kinds,
  };

  // RAG-level outcomes (rate_limited / embedding_unavailable / results) are carried
  // in the payload — always 200. An unexpected DB throw becomes a structured 500,
  // never an uncaught exception that leaks a stack.
  try {
    const { payload } = await deps.search(params);
    return json(payload, 200);
  } catch (err) {
    log.warn("templates RAG search failed", { sandbox: sandboxName, error: String(err) });
    recordBroker5xx({ route: TEMPLATES_RAG_PROXY_PREFIX, sandbox: sandboxName, status: 500 });
    return json({ query: parsed.query, results: [], error: "search_failed" }, 500);
  }
}
