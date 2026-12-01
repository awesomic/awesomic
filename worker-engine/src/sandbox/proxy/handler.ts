// worker-engine/src/sandbox/proxy/handler.ts

import { randomUUID } from "node:crypto";
import { SITE_MANAGEMENT_PROXY_PREFIX } from "@/agent/capabilities/site-management-broker-contract.ts";
import { STUDIO_TOOLS_PROXY_PREFIX } from "@/agent/capabilities/studio-tools-broker-contract.ts";
import { isManagedCodexRoute } from "@/agent/provider-auth/managed-codex-route.ts";
import { PROJECT_FILES_PROXY_PREFIX } from "@/project-files/agent-project-file-sync-contract.ts";
import { TRANSFER_PROXY_PREFIX } from "@/projects/transfer-broker-contract.ts";
import type { RecordRuntimeLlmUsage, RuntimeLlmUsageContext } from "@/runtime/runtime-llm-usage-recorder.ts";
import { RUNTIME_TOKEN_PREFIX, type VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_PROXY_SESSION_ID_HEADER,
  RUNTIME_PROXY_TURN_ID_HEADER,
  RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
  type RuntimeTokenAudience,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import { IMAGE_GEN_MODEL_IDS, VIDEO_GEN_MODEL_IDS } from "@/tools/imagegen/model-catalog.ts";
import { OPENROUTER_IMAGES_PATH } from "@/tools/imagegen/openrouter-images-api.ts";
import { VIDEO_STUDIO_PROXY_PREFIX } from "@/video-studio/agent-broker-contract.ts";
import {
  type ObserveAnthropicProxyActivity,
  type ObserveAnthropicProxyMessageDelta,
  wrapAnthropicResponseWithMessageDeltas,
} from "./anthropic-message-deltas.ts";
import {
  type BrokeredMediaCharge,
  brokeredMediaImageOccurrenceId,
  classifyBrokeredMediaRequest,
  wrapResponseWithBrokeredMediaCapture,
} from "./brokered-media-usage.ts";
import { withoutIngressHeaders } from "./ingress-headers.ts";
import type { ResolveOpenAiUpstream } from "./managed-codex-upstream.ts";
import {
  claimMediaReplay,
  classifyKeyedMediaRequest,
  keepMediaResponseForReplay,
  lookupMediaReplay,
  type MediaReplayLease,
  type MediaReplayScope,
  type MediaRequestReplayStore,
  mediaReplayScopeId,
} from "./media-request-replay.ts";
import {
  MEDIA_REQUEST_INVALID_KEY,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_RESULT_EXPIRED,
  MEDIA_REQUEST_RESULT_EXPIRED_STATUS,
  parseMediaRequestKey,
} from "./media-request-replay-contract.ts";
import { MEDIA_POLICY_REASONS, OpenRouterMediaPolicyError } from "./openrouter-image-admission.ts";
import { prepareOpenRouterLlmRequest } from "./openrouter-llm-request.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import type {
  RecordSandboxLlmUsage,
  SandboxLlmUsageContext,
  SandboxLlmUsageDisposition,
} from "./sandbox-llm-usage-recorder.ts";
import { isSandboxTokenRevoked, sandboxTokenIssuer, validateSandboxTokenWithScope } from "./tokens.ts";
import { BROKER_UPSTREAM_RESPONSE_HEADER, classifyUpstreamTransportError } from "./upstream-transport-contract.ts";
import {
  type ObservedLlmUsage,
  type ProxyLlmProvider,
  wrapResponseWithSettledUsageCapture,
  wrapResponseWithUsageCapture,
} from "./usage-capture.ts";

export { PROJECT_FILES_PROXY_PREFIX, SITE_MANAGEMENT_PROXY_PREFIX, TRANSFER_PROXY_PREFIX, VIDEO_STUDIO_PROXY_PREFIX };

const log = createLogger("sandbox-proxy");
const ANTHROPIC_ABORT_ESTIMATED_BYTES_PER_TOKEN = 4;

/**
 * Async verifier for DB-backed `rt_` runtime tokens (persistent DO servers).
 * Injected from the server mount where the RuntimeTokenStore lives; when absent
 * (tests, feature off) `rt_` tokens are rejected — never silently trusted.
 */
export type VerifyRuntimeProxyToken = (input: {
  token: string;
  audience: RuntimeTokenAudience;
  /**
   * Session identity supplied independently by the broker client, never
   * inferred from the token row being verified.
   */
  sessionId: string;
}) => Promise<VerifyRuntimeTokenResult>;

const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export { RUNTIME_PROXY_SESSION_ID_HEADER };

/** Parse the independent session scope once at each broker request boundary. */
export function runtimeProxySessionIdFromRequest(req: Request): string | null {
  const value = req.headers.get(RUNTIME_PROXY_SESSION_ID_HEADER);
  return value && UUID_RE.test(value) ? value : null;
}

function runtimeProxyTurnIdFromRequest(req: Request): string | null {
  const value = req.headers.get(RUNTIME_PROXY_TURN_ID_HEADER);
  return value && UUID_RE.test(value) ? value : null;
}

// Route prefixes for the host broker proxies. Single-sourced here: the handler
// strips them, `api/server.ts` mounts on them, `agent/providers/sandbox-mcp.ts`
// builds the in-sandbox base URL from OPENROUTER, and the Caddyfile `@proxy`
// matcher allowlists them (pinned by a characterization test). Rename in ONE place.
export const OPENAI_PROXY_PREFIX = "/proxy/openai";
export const ANTHROPIC_PROXY_PREFIX = "/proxy/anthropic";
export const OPENROUTER_LLM_PROXY_PREFIX = "/proxy/llm-openrouter";
export const OPENROUTER_PROXY_PREFIX = "/proxy/openrouter";
/** RPC (not a key-swap proxy): host runs templates RAG, see proxy/templates-rag.ts. */
export const TEMPLATES_RAG_PROXY_PREFIX = "/proxy/templates-rag";
/** RPC (not a key-swap proxy): host fetches+screenshots a URL, see proxy/browse.ts.
 *  The microVM has no egress; browse_url is brokered here so it reaches parity. */
export const BROWSE_PROXY_PREFIX = "/proxy/browse";
/** RPC (not a key-swap proxy): host runs the app dev-server lifecycle on behalf of a
 *  persistent DO runtime, see proxy/app-runtime.ts. Only `rt_` runtime tokens are
 *  honored here — a stateless `sbx_` Vercel token has no persistent app runtime. */
export const APP_RUNTIME_PROXY_PREFIX = "/proxy/app-runtime";
export const MEMORY_PROXY_PREFIX = "/proxy/memory";
/** cursor-agent (Connect-RPC) → host, see proxy/cursor.ts. Stateful key-swap: the
 *  real CURSOR_API_KEY is injected only on /auth/exchange_user_api_key; the issued
 *  JWT is tracked so every later call (incl. the chat stream) stays rate-limited. */
export const CURSOR_PROXY_PREFIX = "/proxy/cursor";
/** All sandbox→host route prefixes — the Caddyfile edge allowlist must cover each. */
export const SANDBOX_PROXY_PREFIXES = [
  OPENAI_PROXY_PREFIX,
  ANTHROPIC_PROXY_PREFIX,
  OPENROUTER_LLM_PROXY_PREFIX,
  OPENROUTER_PROXY_PREFIX,
  TEMPLATES_RAG_PROXY_PREFIX,
  BROWSE_PROXY_PREFIX,
  PROJECT_FILES_PROXY_PREFIX,
  SITE_MANAGEMENT_PROXY_PREFIX,
  STUDIO_TOOLS_PROXY_PREFIX,
  VIDEO_STUDIO_PROXY_PREFIX,
  APP_RUNTIME_PROXY_PREFIX,
  MEMORY_PROXY_PREFIX,
  TRANSFER_PROXY_PREFIX,
  CURSOR_PROXY_PREFIX,
] as const;

export interface ProxyDeps {
  /** Compatible with `fetch` but typed loosely so test stubs don't require Bun's `preconnect`. */
  upstreamFetch: (req: Request) => Promise<Response>;
  getApiKey: () => string;
  /** Worker-owned per-turn route; never accepts an upstream from the sandbox. */
  resolveOpenAiUpstream?: ResolveOpenAiUpstream;
  /** Per-sandbox rate limiter. Defaults to the process-wide limiter; injectable for tests. */
  rateLimiter?: ProxyRateLimiter;
  /** Verifies `rt_` runtime tokens (DO servers). Absent → `rt_` tokens are 401. */
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
  /**
   * Broker-side usage observation for `rt_`-authenticated responses (the
   * billing floor — runtime/runtime-llm-usage-recorder.ts). Fire-and-forget;
   * never applied to stateless `sbx_` sandbox tokens.
   */
  recordLlmUsage?: RecordRuntimeLlmUsage;
  /**
   * sbx_ billing floor: idempotent capture of a Vercel-sandbox Anthropic, OpenAI
   * or OpenRouter LLM response into sandbox_llm_usage. Parallel to `recordLlmUsage` for rt_.
   */
  recordSandboxLlmUsage?: RecordSandboxLlmUsage;
  /** Durable Vercel replay fence, awaited before any signed turn request reaches an upstream. */
  admitSandboxLlmRequest?: (input: {
    sessionId: string;
    turnId: string;
    recoveryGeneration: 0 | 1;
    recoveryOwner: string | null;
  }) => Promise<boolean>;
  /**
   * H3 body-size cap for the thin anthropic broker (bytes). A POST larger than
   * this is rejected 413. Absent → no cap. Parsed once from the buffered body.
   */
  anthropicMaxRequestBytes?: number;
  /** Streams host-trusted Anthropic SSE text deltas to the active Studio session. */
  onAnthropicMessageDelta?: ObserveAnthropicProxyMessageDelta;
  /** Streams the model's live phase (thinking, a tool starting) to the active Studio session. */
  onAnthropicActivity?: ObserveAnthropicProxyActivity;
  /** Trusted media-model allowlist, including any operator-selected defaults. */
  openRouterImageModelIds?: readonly string[];
  openRouterVideoModelIds?: readonly string[];
  /** Read-only durable provider policy used before media-shape validation. */
  resolveOpenRouterMediaPolicy?: ResolveOpenRouterMediaPolicy;
  /**
   * Optional server-owned per-image reservation seam. It runs only after the
   * durable sandbox turn fence and only for a validated Cursor-free image.
   */
  admitOpenRouterImageRequest?: OpenRouterImageAdmissionHook;
  /**
   * Billing authority for brokered media: what the host itself saw the upstream
   * charge for this session. The agent worker settles these against the turn's
   * usage context, so a provider-authored tool result can never mint a charge.
   */
  observeBrokeredMediaSpend?: ObserveBrokeredMediaSpend;
  /**
   * Shared store that answers a client's retry of one keyed paid media request
   * (media-request-replay-contract.ts) from the first attempt's result, so a
   * response lost on the way back to the sandbox is never paid for twice.
   */
  mediaRequestReplay?: MediaRequestReplayStore;
  /** Injectable warning sink for focused transport-contract tests. */
  logger?: Pick<Logger, "warn">;
}

export type ObserveBrokeredMediaSpend = (input: {
  sessionId: string;
  /** Signed accepted-message identity from the sandbox token, never request input. */
  turnId: string;
  charge: BrokeredMediaCharge;
}) => void;

export type OpenRouterMediaPolicy = Readonly<{ kind: "standard"; videoAllowed: boolean }>;

export type ResolveOpenRouterMediaPolicy = (input: {
  sandboxName: string;
  sessionId: string | null;
  turnId: string | null;
  operation: "image_create" | "video_create" | "video_read" | "generation_lookup";
  model?: string;
  runtimeTeamId: string | null;
  runtimeProjectId: string | null;
}) => Promise<OpenRouterMediaPolicy>;

export type OpenRouterImageAdmissionResult = Readonly<{ admitted: true }> | Readonly<{ admitted: false }>;

export type OpenRouterImageAdmissionHook = (input: {
  sandboxName: string;
  sessionId: string | null;
  turnId: string | null;
  imageOccurrenceId: string;
  model: string;
  imageCount: number;
}) => Promise<OpenRouterImageAdmissionResult>;

interface ProxyConfig {
  prefix: string;
  upstream: string;
  /**
   * Inference endpoints an in-sandbox agent legitimately needs. The proxy injects
   * the real key, so without an allowlist a compromised agent could exfiltrate the
   * key's full account scope (uploads, fine-tuning, deletes). Restrict to inference.
   */
  allowedPaths?: string[];
  /**
   * Exact (method, path) allowlist. When set it REPLACES the `allowedPaths`
   * prefix match with an exact-string, method-bound check, so no sub-path leaks
   * (e.g. `/v1/messages/batches` under `/v1/messages`) and no wrong-method reuse.
   * H3: the credential-bearing anthropic broker uses this tight surface.
   */
  allowedRoutes?: ReadonlyArray<{ method: string; path: string }>;
  /** Audience an `rt_` runtime token must carry to use THIS endpoint (RFC: one audience per endpoint). */
  runtimeAudience: RuntimeTokenAudience;
  /** Require an exact audience on stateless `sbx_` tokens too. */
  requireSandboxAudience?: boolean;
  /** Which upstream's wire shapes the usage scanner should expect. */
  llmProvider: ProxyLlmProvider;
  /** Read the per-sandbox token from the request (provider-specific header). */
  extractToken: (headers: Headers) => string | null;
  /** Swap in the real upstream key on the outgoing request (provider-specific header). */
  injectKey: (headers: Headers, apiKey: string) => void;
}

const OPENAI: ProxyConfig = {
  prefix: OPENAI_PROXY_PREFIX,
  upstream: "https://api.openai.com",
  allowedPaths: ["/v1/responses", "/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/models"],
  runtimeAudience: RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI,
  llmProvider: "openai",
  extractToken: (h) => BEARER_RE.exec(h.get("Authorization") ?? "")?.[1] ?? null,
  injectKey: (h, key) => h.set("Authorization", `Bearer ${key}`),
};

const ANTHROPIC: ProxyConfig = {
  prefix: ANTHROPIC_PROXY_PREFIX,
  upstream: "https://api.anthropic.com",
  // H3: exact (method, path) surface for the in-sandbox claude CLI's real calls
  // (POST inference + POST token-count + GET model list). The prefix allowlist
  // would admit `/v1/messages/batches`, admin, and beta sub-paths; this does not.
  // V1 adversarial-canary verification items (deferred — needs the thin runtime
  // actually running, which is PR-B/V1): (3) capture the live CLI's real request
  // HEADER set to decide whether to add a strict header-NAME allowlist on top of
  // this body-SIZE cap; (4) confirm the CLI's real path set against a live trace —
  // specifically whether it calls `GET /v1/models/{id}`, which this exact match
  // would 403. The plan H7 canary already exercises batches/model-pin/allowlist.
  allowedRoutes: [
    { method: "POST", path: "/v1/messages" },
    { method: "POST", path: "/v1/messages/count_tokens" },
    { method: "GET", path: "/v1/models" },
  ],
  runtimeAudience: RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
  // H2/H3: a stateless sbx_ token must carry `llm.anthropic` to reach this
  // credential-bearing broker, so a general/other-broker token can't be replayed
  // here. Vercel issuance mints the scoped token (sandbox/lifecycle.ts); the DB
  // rt_ path is already audience-pinned above.
  requireSandboxAudience: true,
  llmProvider: "anthropic",
  // The in-sandbox claude CLI authenticates with x-api-key (Anthropic style); it
  // carries the per-sandbox proxy token there. Fall back to Bearer for parity.
  extractToken: (h) => h.get("x-api-key") || (BEARER_RE.exec(h.get("Authorization") ?? "")?.[1] ?? null),
  injectKey: (h, key) => {
    h.delete("Authorization");
    h.set("x-api-key", key);
  },
};

const OPENROUTER_LLM: ProxyConfig = {
  prefix: OPENROUTER_LLM_PROXY_PREFIX,
  upstream: "https://openrouter.ai",
  allowedPaths: ["/api/v1/chat/completions", "/api/v1/models"],
  runtimeAudience: RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  requireSandboxAudience: true,
  llmProvider: "openrouter",
  extractToken: (h) => BEARER_RE.exec(h.get("Authorization") ?? "")?.[1] ?? null,
  injectKey: (h, key) => h.set("Authorization", `Bearer ${key}`),
};

const OPENROUTER_MEDIA: ProxyConfig = {
  prefix: OPENROUTER_PROXY_PREFIX,
  upstream: "https://openrouter.ai",
  // imagegen (generate_image / edit_image) calls OpenRouter's chat-completions
  // with an image modality; /models is for capability probes. Video submit,
  // poll, content download, and generation-cost lookup also stay behind the
  // broker so in-sandbox agents do not need direct OpenRouter/CDN egress.
  allowedPaths: [
    "/api/v1/chat/completions",
    `/api/v1${OPENROUTER_IMAGES_PATH}`,
    "/api/v1/models",
    "/api/v1/videos",
    "/api/v1/generation",
  ],
  runtimeAudience: RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
  requireSandboxAudience: true,
  llmProvider: "openrouter",
  extractToken: (h) => BEARER_RE.exec(h.get("Authorization") ?? "")?.[1] ?? null,
  injectKey: (h, key) => h.set("Authorization", `Bearer ${key}`),
};

function isOpenRouterVideoPath(path: string): boolean {
  return path === "/api/v1/videos" || path.startsWith("/api/v1/videos/") || path === "/api/v1/generation";
}

async function handleProxy(req: Request, cfg: ProxyConfig, deps: ProxyDeps): Promise<Response> {
  // Auth: validate the per-sandbox token (NOT the real upstream key).
  const token = cfg.extractToken(req.headers);
  if (!token) return new Response("missing token", { status: 401 });
  let sandboxName: string;
  let sessionScope: string | null = null;
  let sandboxTurnScope: string | null = null;
  let sandboxRecoveryGeneration: 0 | 1 = 0;
  let sandboxRecoveryOwner: string | null = null;
  let runtimeTeamId: string | null = null;
  let runtimeProjectId: string | null = null;
  let runtimeCtx: RuntimeLlmUsageContext | null = null;
  // A DB-backed runtime token that names its own turn already proves that turn;
  // only a header-carried turn (OpenRouter media) still needs durable admission.
  let turnProvenByRuntimeToken = false;
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    // DB-backed runtime token (persistent DO server): audience-pinned to this
    // endpoint, fails closed on suspend/delete/billing-termination via the
    // server-status check inside verify().
    if (!deps.verifyRuntimeToken) return new Response("invalid token", { status: 401 });
    const expectedSessionId = runtimeProxySessionIdFromRequest(req);
    if (!expectedSessionId) {
      return new Response("invalid token", { status: 401 });
    }
    const verified = await deps.verifyRuntimeToken({
      token,
      audience: cfg.runtimeAudience,
      sessionId: expectedSessionId,
    });
    if (!verified.ok) return new Response("invalid token", { status: 401 });
    sandboxName = runtimeServerName(verified.serverId);
    runtimeCtx = {
      tokenId: verified.tokenId,
      serverId: verified.serverId,
      teamId: verified.teamId,
      sessionId: verified.sessionId,
    };
    sessionScope = verified.sessionId;
    turnProvenByRuntimeToken = cfg === OPENAI || cfg === ANTHROPIC || cfg === OPENROUTER_LLM;
    sandboxTurnScope = turnProvenByRuntimeToken ? (verified.turnId ?? null) : runtimeProxyTurnIdFromRequest(req);
    runtimeTeamId = verified.teamId;
    runtimeProjectId = verified.projectId;
  } else {
    const validated = validateSandboxTokenWithScope(
      token,
      cfg.requireSandboxAudience ? cfg.runtimeAudience : undefined,
    );
    if (!validated) return new Response("invalid token", { status: 401 });
    // Cross-worker revocation: a token revoked on another worker (Redis denylist).
    if (await isSandboxTokenRevoked(token)) return new Response("token revoked", { status: 401 });
    sandboxName = validated.sandboxName;
    sessionScope = validated.runScope || null;
    sandboxTurnScope = validated.turnScope || null;
    sandboxRecoveryGeneration = validated.recoveryGeneration;
    sandboxRecoveryOwner = validated.recoveryOwner ?? null;
  }

  // Rate limit per sandbox: the proxy injects the real key, so a runaway agent
  // could drain the account without a frequency bound (see rate-limit.ts).
  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, sessionScope));
  if (!decision.allowed) {
    return new Response("rate limit exceeded", {
      status: 429,
      headers: { "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)) },
    });
  }

  // Build upstream URL, restricted to the inference allowlist.
  const url = new URL(req.url);
  if (!url.pathname.startsWith(cfg.prefix)) return new Response("wrong route", { status: 404 });
  const strippedPath = url.pathname.slice(cfg.prefix.length);
  if (cfg.allowedRoutes) {
    // Exact, method-bound: no sub-path leak, no wrong-method reuse.
    if (!cfg.allowedRoutes.some((r) => r.method === req.method && r.path === strippedPath)) {
      return new Response("endpoint not allowed", { status: 403 });
    }
  } else if (!cfg.allowedPaths?.some((p) => strippedPath === p || strippedPath.startsWith(`${p}/`))) {
    return new Response("endpoint not allowed", { status: 403 });
  }

  // H3 request-shape guard for the credential-bearing anthropic broker: buffer
  // the POST body ONCE, enforce a body-size cap, then
  // forward the buffered bytes (never re-read untrusted input). Rejected before
  // any admission state is touched. Non-anthropic routes keep streaming.
  //
  // Stateless sbx_ (thin) traffic ONLY. rt_ runtime turns (persistent DO servers,
  // the classic path) share this broker but must stay byte-for-byte unchanged:
  // the size cap is thin-pilot config, so applying it to rt_ would resize-limit
  // legitimate classic turns. rt_ keeps streaming
  // its body straight through, exactly as before this hardening existed.
  let bufferedForwardBody: string | null = null;
  let anthropicAbortUsageEstimate: ObservedLlmUsage | null = null;
  if (cfg === ANTHROPIC && !runtimeCtx && req.method === "POST") {
    const maxBytes = deps.anthropicMaxRequestBytes;
    // Reject an oversized body from its declared Content-Length BEFORE buffering,
    // so a huge upload is refused up front; the post-buffer check stays as backstop
    // for a missing/lying header.
    if (maxBytes) {
      const declaredBytes = Number(req.headers.get("content-length"));
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        return new Response("request body too large", { status: 413 });
      }
    }
    const rawBody = await req.text();
    if (maxBytes && Buffer.byteLength(rawBody) > maxBytes) {
      return new Response("request body too large", { status: 413 });
    }
    if (strippedPath === "/v1/messages") {
      let model = "anthropic/unknown";
      try {
        const parsed = JSON.parse(rawBody) as { model?: unknown };
        if (typeof parsed?.model === "string" && parsed.model) model = parsed.model;
      } catch {
        // Preserve upstream ownership of malformed-request rejection.
      }
      // If the caller disconnects before the first usage-bearing frame, retain a
      // durable request-size estimate for observability. Raw UTF-8 bytes are not
      // authoritative token usage (and do not reveal prompt-cache pricing), so
      // the recorder persists this fallback with zero billable cost.
      anthropicAbortUsageEstimate = {
        model,
        inputTokens: Math.max(1, Math.ceil(Buffer.byteLength(rawBody) / ANTHROPIC_ABORT_ESTIMATED_BYTES_PER_TOKEN)),
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        providerCostUsd: undefined,
      };
    }
    bufferedForwardBody = rawBody;
  }
  // The OpenRouter LLM broker spends the host key on whatever model the body
  // names, so every POST is pinned to Studio's OpenCode models and forced to
  // return usage before any admission state or upstream work.
  if (cfg === OPENROUTER_LLM && req.method === "POST") {
    const prepared = await prepareOpenRouterLlmRequest(req);
    if (!prepared.ok) return prepared.response;
    bufferedForwardBody = prepared.body;
  }

  // Bind the exact signed turn before any media authorization query. The
  // policy resolver reads this durable admission row and still runs before
  // provider/media upstream work.
  if (sandboxTurnScope && !turnProvenByRuntimeToken) {
    if (
      !sessionScope ||
      !UUID_RE.test(sessionScope) ||
      !UUID_RE.test(sandboxTurnScope) ||
      !deps.admitSandboxLlmRequest
    ) {
      return new Response("sandbox provider admission unavailable", { status: 503 });
    }
    let admitted = false;
    try {
      admitted = await deps.admitSandboxLlmRequest({
        sessionId: sessionScope,
        turnId: sandboxTurnScope,
        recoveryGeneration: sandboxRecoveryGeneration,
        recoveryOwner: sandboxRecoveryOwner,
      });
    } catch {
      return new Response("sandbox provider admission unavailable", { status: 503 });
    }
    if (!admitted) return new Response("sandbox provider admission denied", { status: 403 });
  }

  // Fail loud on a missing upstream key before upstream work, so an operator
  // misconfiguration (empty ANTHROPIC_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY,
  // the last NOT validated by loadConfig) cannot forward an empty credential.
  // Forwarding "" would 401 every in-sandbox call and surface only as opaque turn failures — a
  // 503 with a clear message points the operator straight at the misconfiguration.
  let origin = cfg.upstream;
  let apiKey = deps.getApiKey();
  let managedCodex = false;
  if (cfg === OPENAI && deps.resolveOpenAiUpstream) {
    try {
      const resolved = await deps.resolveOpenAiUpstream({ sessionId: sessionScope, turnId: sandboxTurnScope });
      origin = resolved.origin;
      apiKey = resolved.apiKey;
      managedCodex = isManagedCodexRoute(resolved.route);
    } catch {
      return new Response("Codex route unavailable; check the selected route configuration", { status: 503 });
    }
  }
  if (
    managedCodex &&
    !(
      (req.method === "POST" && strippedPath === "/v1/responses") ||
      (req.method === "GET" && strippedPath === "/v1/models")
    )
  )
    return new Response("endpoint not allowed", { status: 403 });
  if (!apiKey) return new Response("upstream API key not configured", { status: 503 });

  // A keyed paid media create, or a replay request for its lost answer, is
  // answered from the first attempt before media policy and image admission:
  // nothing new is spent, and a result this turn already paid for is delivered
  // even if it used up the balance. A replay request never goes upstream.
  let mediaReplayScope: MediaReplayScope | null = null;
  const keyedMediaRequest = cfg === OPENROUTER_MEDIA ? classifyKeyedMediaRequest(req.method, strippedPath) : null;
  const rawMediaRequestKey = req.headers.get(MEDIA_REQUEST_KEY_HEADER);
  if (keyedMediaRequest && rawMediaRequestKey !== null && deps.mediaRequestReplay && sessionScope && sandboxTurnScope) {
    const requestKey = parseMediaRequestKey(rawMediaRequestKey);
    if (!requestKey) return Response.json({ error: { code: MEDIA_REQUEST_INVALID_KEY } }, { status: 400 });
    mediaReplayScope = { sandboxName, sessionId: sessionScope, turnId: sandboxTurnScope, requestKey };
    const answered = await lookupMediaReplay(deps.mediaRequestReplay, mediaReplayScope, keyedMediaRequest, req.signal);
    if (answered) return answered;
  } else if (keyedMediaRequest === "replay" && rawMediaRequestKey !== null) {
    // No scoped store holds this key here, so there is nothing to hand over.
    return Response.json(
      { error: { code: MEDIA_REQUEST_RESULT_EXPIRED } },
      { status: MEDIA_REQUEST_RESULT_EXPIRED_STATUS },
    );
  } else if (keyedMediaRequest === "create" && rawMediaRequestKey !== null) {
    // Without a signed turn (the host OpenCode lane) the broker cannot scope the
    // key, so it keeps nothing and a lost answer's replay request gets
    // RESULT_EXPIRED rather than the image. Rare on loopback; keep it visible.
    (deps.logger ?? log).warn("keyed media request without a replay scope", {
      event: "media_request_replay_unscoped",
      broker_route: cfg.prefix,
      has_session: Boolean(sessionScope),
      has_turn: Boolean(sandboxTurnScope),
    });
  }

  const usageAttemptId = randomUUID();

  let preparedImageAdmissionInput: PreparedOpenRouterImageAdmissionInput | null = null;
  if (cfg === OPENROUTER_MEDIA) {
    const mediaValidation = await validateOpenRouterMediaRequest(
      req,
      strippedPath,
      {
        image: deps.openRouterImageModelIds ?? IMAGE_GEN_MODEL_IDS,
        video: deps.openRouterVideoModelIds ?? VIDEO_GEN_MODEL_IDS,
      },
      {
        sandboxName,
        sessionId: sessionScope,
        turnId: sandboxTurnScope,
        runtimeTeamId,
        runtimeProjectId,
      },
      deps.resolveOpenRouterMediaPolicy,
    );
    if (!mediaValidation.ok) return mediaValidation.response;
    preparedImageAdmissionInput = mediaValidation.imageAdmissionInput;
  }
  const upstreamUrl = origin + strippedPath + url.search;

  // An sbx_ image may reserve only behind the signed durable turn
  // fence above. rt_ requests already passed the DB-backed runtime-token fence.
  if (preparedImageAdmissionInput && !runtimeCtx && !sandboxTurnScope) {
    return new Response("sandbox provider admission unavailable", { status: 503 });
  }

  if (preparedImageAdmissionInput && !deps.admitOpenRouterImageRequest) {
    return Response.json({ error: { code: "IMAGE_ADMISSION_UNAVAILABLE" } }, { status: 503 });
  }

  if (preparedImageAdmissionInput && deps.admitOpenRouterImageRequest) {
    let imageAdmission: OpenRouterImageAdmissionResult;
    try {
      imageAdmission = await deps.admitOpenRouterImageRequest({
        ...preparedImageAdmissionInput,
        imageOccurrenceId: `imgocc_v1_${randomUUID()}`,
      });
    } catch {
      return Response.json({ error: { code: "IMAGE_ADMISSION_UNAVAILABLE" } }, { status: 503 });
    }
    if (!imageAdmission.admitted) {
      return Response.json({ error: { code: "IMAGE_ADMISSION_DENIED" } }, { status: 402 });
    }
  }

  // Swap the sandbox token for the real key (which never enters the sandbox).
  const upstreamHeaders = managedCodex
    ? new Headers({
        "Content-Type": req.headers.get("Content-Type") ?? "application/json",
        Accept: req.headers.get("Accept") ?? "text/event-stream",
      })
    : new Headers(req.headers);
  withoutIngressHeaders(upstreamHeaders);
  cfg.injectKey(upstreamHeaders, apiKey);
  upstreamHeaders.delete("Host");
  // A normalized body no longer matches the caller's declared length.
  if (bufferedForwardBody !== null) upstreamHeaders.delete("content-length");
  // Broker-only proof of the independently known session. Upstream providers
  // neither need nor should learn Studio's internal session identifier.
  upstreamHeaders.delete(RUNTIME_PROXY_SESSION_ID_HEADER);
  upstreamHeaders.delete(RUNTIME_PROXY_TURN_ID_HEADER);
  upstreamHeaders.delete(MEDIA_REQUEST_KEY_HEADER);

  const upstreamReq = new Request(upstreamUrl, {
    method: req.method,
    headers: upstreamHeaders,
    body: ["GET", "HEAD"].includes(req.method)
      ? undefined
      : bufferedForwardBody !== null
        ? bufferedForwardBody
        : req.body,
    // duplex: "half" is required for streaming request bodies in Bun/Node fetch.
    // TypeScript's RequestInit doesn't include it, but Bun supports it at runtime.
    duplex: "half",
    // None of these three upstreams have a legitimate reason to redirect these
    // inference paths. Without this, a compromised/misconfigured upstream could
    // 3xx the proxy to an internal address and have the response piped straight
    // back to the sandbox as if it came from the real provider. Bun surfaces the
    // raw 3xx (readable status/Location) under "manual" rather than an opaque
    // redirect — handled below.
    redirect: "manual",
  } as RequestInit);

  // Claim the key last, so no rejection between here and the upstream call can strand it.
  let mediaReplayLease: MediaReplayLease | null = null;
  if (mediaReplayScope && deps.mediaRequestReplay) {
    const claimed = await claimMediaReplay(deps.mediaRequestReplay, mediaReplayScope);
    if ("response" in claimed) return claimed.response;
    mediaReplayLease = claimed.lease;
  }

  const upstreamStartedAt = performance.now();
  let upstream: Response;
  try {
    upstream = await deps.upstreamFetch(upstreamReq);
  } catch (error) {
    if (mediaReplayLease) {
      // Only a failure that provably never reached the upstream frees the key.
      // Any other may have been accepted (and paid) before the connection broke,
      // so the key stays answered without a copy: a same-key ask gets
      // RESULT_EXPIRED, never a second upstream call.
      const transport = classifyUpstreamTransportError(error);
      const neverSent = transport.failurePhase === "pre_connect";
      await (neverSent ? mediaReplayLease.release() : mediaReplayLease.complete(null)).catch(() => undefined);
      // Say so now rather than with a 500 a client would retry as a new request.
      if (!neverSent && !isOpenRouterVideoPath(strippedPath)) {
        (deps.logger ?? log).warn("sandbox proxy upstream request failed", {
          event: "sandbox_proxy_upstream_failure",
          provider: cfg.llmProvider,
          broker_route: cfg.prefix,
          failure_phase: transport.failurePhase,
          error_code: transport.errorCode,
          latency_ms: Math.round(performance.now() - upstreamStartedAt),
          media_replay: "kept_without_copy",
        });
        return Response.json(
          { error: { code: MEDIA_REQUEST_RESULT_EXPIRED } },
          { status: MEDIA_REQUEST_RESULT_EXPIRED_STATUS },
        );
      }
    }
    if (managedCodex) return new Response(`${instanceDefaults.managedCodexProxyName} is unavailable`, { status: 502 });
    if (cfg !== OPENROUTER_MEDIA || !isOpenRouterVideoPath(strippedPath)) throw error;
    const classified = classifyUpstreamTransportError(error);
    const requestId = crypto.randomUUID();
    (deps.logger ?? log).warn("sandbox proxy upstream request failed", {
      event: "sandbox_proxy_upstream_failure",
      provider: cfg.llmProvider,
      broker_route: cfg.prefix,
      request_id: requestId,
      failure_phase: classified.failurePhase,
      error_code: classified.errorCode,
      latency_ms: Math.round(performance.now() - upstreamStartedAt),
    });
    return new Response(JSON.stringify({ error: classified.error }), {
      status: 502,
      headers: {
        "Content-Type": "application/json",
        "X-Request-ID": requestId,
      },
    });
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await mediaReplayLease?.release().catch(() => undefined);
    await upstream.body?.cancel();
    return new Response("upstream redirect not allowed", { status: 502 });
  }
  if (managedCodex && !upstream.ok) {
    await upstream.body?.cancel();
    return new Response(`${instanceDefaults.managedCodexProxyName} rejected the request`, { status: upstream.status });
  }
  // Bun's fetch transparently DECOMPRESSES the upstream body but leaves the
  // `Content-Encoding` header intact. Returning it verbatim makes a strict client
  // (the in-sandbox Claude CLI) try to gunzip an already-plain body → ZlibError.
  // Strip the now-stale encoding/length headers so the body matches its headers;
  // the edge (Caddy) re-compresses with a correct header if it wants to.
  const responseHeaders = managedCodex
    ? new Headers({ "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" })
    : new Headers(upstream.headers);
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  if (cfg === OPENROUTER_MEDIA) responseHeaders.set(BROKER_UPSTREAM_RESPONSE_HEADER, "1");
  let response = new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
  if (cfg === ANTHROPIC && sessionScope && (deps.onAnthropicMessageDelta || deps.onAnthropicActivity)) {
    response = wrapAnthropicResponseWithMessageDeltas(
      response,
      { sessionId: sessionScope, turnId: sandboxTurnScope },
      { onMessageDelta: deps.onAnthropicMessageDelta, onActivity: deps.onAnthropicActivity },
      req.signal,
    );
  }
  // Media billing authority: the host paid this upstream request with its own
  // key, so what it reads back here is the charge. The provider-authored MCP
  // tool result is a claim about that spend, never the evidence of it.
  const observeMediaSpend = deps.observeBrokeredMediaSpend;
  if (cfg === OPENROUTER_MEDIA && sessionScope && sandboxTurnScope && observeMediaSpend) {
    const mediaKind = classifyBrokeredMediaRequest(req.method, strippedPath);
    if (mediaKind) {
      const billingSessionId = sessionScope;
      const billingTurnId = sandboxTurnScope;
      response = wrapResponseWithBrokeredMediaCapture(
        response,
        mediaKind,
        // A keyed request has one charge identity per logical request, so the
        // ledger's once-per-occurrence claim refuses a second charge for it.
        brokeredMediaImageOccurrenceId(mediaReplayScope ? mediaReplayScopeId(mediaReplayScope) : randomUUID()),
        (charge) =>
          observeMediaSpend({
            sessionId: billingSessionId,
            turnId: billingTurnId,
            // Images API omits model; attribute its charge to the admitted request.
            charge:
              strippedPath === `/api/v1${OPENROUTER_IMAGES_PATH}`
                ? { ...charge, model: preparedImageAdmissionInput?.model ?? charge.model }
                : charge,
          }),
        // The broker deliberately refuses to invent a price it did not see, so
        // this generation is simply not billed. Say so: the upstream key was
        // charged either way, and without this the under-billing leaves no trace.
        (unbilled) =>
          log.error("brokered media generation could not be priced", {
            event: "brokered_media_unbilled",
            session_id: billingSessionId,
            media_kind: unbilled.kind,
            model: unbilled.model,
            reason: unbilled.reason,
          }),
      );
    }
  }
  if (mediaReplayLease) response = keepMediaResponseForReplay(response, mediaReplayLease);

  // Billing floor: observe what this rt_-authenticated response actually
  // consumed (runtime turns only — sbx_ sandbox tokens are out of scope). The
  // tee is byte-transparent and fires the fire-and-forget recorder at stream
  // end; the reconciliation sweep bills any excess over turn-reported usage.
  const record = deps.recordLlmUsage;
  if (runtimeCtx && record) {
    const ctx = runtimeCtx;
    return wrapResponseWithUsageCapture(response, cfg.llmProvider, (usage) => record(ctx, cfg.llmProvider, usage));
  }

  // sbx_ accounting floor (Anthropic/OpenAI/OpenRouter LLM): record usage the
  // broker observed, including partial usage before an interrupted stream.
  // Anthropic alone can retain a request-derived input estimate when usage never
  // arrives; that estimate is explicitly non-billable. The reconciler bills only
  // authoritative captured usage in excess of Studio-billable parser rows, so
  // OpenCode's self-reported turn cost is netted, never billed twice.
  // sandbox_llm_usage keys rows by Studio session UUID; the host OpenCode lane
  // scopes its token to the provider's own session id and is not a sandbox row.
  const sandboxUsageSessionId =
    sessionScope && (cfg !== OPENROUTER_LLM || UUID_RE.test(sessionScope)) ? sessionScope : null;
  if (
    (cfg === ANTHROPIC || cfg === OPENAI || cfg === OPENROUTER_LLM) &&
    !runtimeCtx &&
    sandboxUsageSessionId &&
    deps.recordSandboxLlmUsage
  ) {
    const usageCtx: SandboxLlmUsageContext = {
      attemptId: usageAttemptId,
      tokenIdentity: sandboxTokenIssuer(token)?.tokenIdentity ?? "",
      sandboxName,
      sessionId: sandboxUsageSessionId,
      turnScope: sandboxTurnScope,
      teamId: null,
    };
    const recordUsage = (usage: ObservedLlmUsage, disposition: SandboxLlmUsageDisposition = "billable") =>
      deps.recordSandboxLlmUsage?.(usageCtx, cfg.llmProvider, usage, disposition);
    return wrapResponseWithSettledUsageCapture(
      response,
      cfg.llmProvider,
      {
        onSettled: recordUsage,
        onAborted: (usage) => {
          if (usage) {
            recordUsage(usage);
          } else if (cfg === ANTHROPIC && anthropicAbortUsageEstimate) {
            recordUsage(anthropicAbortUsageEstimate, "observability_only");
          }
        },
      },
      // OpenRouter reports usage only in the final chunk. Its observation keeps
      // draining after a client disconnect, so dropping the connection right
      // before that chunk cannot hide a generation the host key paid for.
      cfg === OPENROUTER_LLM ? undefined : req.signal,
    );
  }
  return response;
}

export function handleOpenAIProxy(req: Request, deps: ProxyDeps): Promise<Response> {
  return handleProxy(req, OPENAI, deps);
}

export function handleAnthropicProxy(req: Request, deps: ProxyDeps): Promise<Response> {
  return handleProxy(req, ANTHROPIC, deps);
}

export function handleOpenRouterProxy(req: Request, deps: ProxyDeps): Promise<Response> {
  return handleProxy(req, OPENROUTER_MEDIA, deps);
}

export function handleOpenRouterLlmProxy(req: Request, deps: ProxyDeps): Promise<Response> {
  return handleProxy(req, OPENROUTER_LLM, deps);
}

type OpenRouterImageAdmissionInput = Parameters<OpenRouterImageAdmissionHook>[0];
type PreparedOpenRouterImageAdmissionInput = Omit<OpenRouterImageAdmissionInput, "imageOccurrenceId">;

type OpenRouterMediaValidationResult =
  | Readonly<{ ok: false; response: Response }>
  | Readonly<{ ok: true; imageAdmissionInput: PreparedOpenRouterImageAdmissionInput | null }>;

/**
 * Studio's refusal of a media request, in OpenRouter's own error envelope
 * `{ error: { code, message } }` and without the upstream relay header, so the
 * client can tell Studio refused it. `message` is the policy's agent-facing
 * reason: a bare code sent the agent through every other model.
 */
function mediaPolicyRefusal(error: unknown, sessionId: string | null): Response {
  const policyError = error instanceof OpenRouterMediaPolicyError ? error : null;
  const status = policyError?.status ?? 503;
  log.warn("sandbox media request refused by policy", {
    event: "sandbox_media_policy_refused",
    status,
    session_id: sessionId,
    reason: policyError?.message ?? "media policy check failed",
  });
  return Response.json(
    {
      error: {
        code: status === 403 ? "IMAGE_POLICY_DENIED" : "IMAGE_POLICY_UNAVAILABLE",
        message: policyError?.agentReason ?? MEDIA_POLICY_REASONS.checkUnavailable,
      },
    },
    { status },
  );
}

async function validateOpenRouterMediaRequest(
  req: Request,
  strippedPath: string,
  allowedModelIds: Readonly<{ image: readonly string[]; video: readonly string[] }>,
  scope: {
    sandboxName: string;
    sessionId: string | null;
    turnId: string | null;
    runtimeTeamId: string | null;
    runtimeProjectId: string | null;
  },
  resolvePolicy: ResolveOpenRouterMediaPolicy | undefined,
): Promise<OpenRouterMediaValidationResult> {
  const isImageChatPath = strippedPath === "/api/v1/chat/completions";
  const isVideoSubmitPath = strippedPath === "/api/v1/videos";
  const isVideoReadPath = req.method === "GET" && /^\/api\/v1\/videos\/[^/]+(?:\/content)?$/.test(strippedPath);
  const isGenerationRead = req.method === "GET" && strippedPath === "/api/v1/generation";
  const isModelsRead = req.method === "GET" && strippedPath === "/api/v1/models";
  const isImageCreate =
    req.method === "POST" && (isImageChatPath || strippedPath === `/api/v1${OPENROUTER_IMAGES_PATH}`);
  const isVideoCreate = req.method === "POST" && isVideoSubmitPath;
  if (!isModelsRead && !isImageCreate && !isVideoCreate && !isVideoReadPath && !isGenerationRead) {
    return { ok: false, response: new Response("media method or path not allowed", { status: 403 }) };
  }
  if (isModelsRead) return { ok: true, imageAdmissionInput: null };

  if (isVideoReadPath || isGenerationRead) {
    if (!resolvePolicy) {
      return {
        ok: false,
        response: Response.json({ error: { code: "IMAGE_POLICY_UNAVAILABLE" } }, { status: 503 }),
      };
    }
    try {
      const policy = await resolvePolicy({
        ...scope,
        operation: isVideoReadPath ? "video_read" : "generation_lookup",
      });
      if (isVideoReadPath && !policy.videoAllowed) {
        return { ok: false, response: new Response("cursor video not allowed", { status: 403 }) };
      }
      return { ok: true, imageAdmissionInput: null };
    } catch (error) {
      return { ok: false, response: mediaPolicyRefusal(error, scope.sessionId) };
    }
  }

  let raw: unknown;
  try {
    raw = await req.clone().json();
  } catch {
    return { ok: false, response: new Response("invalid media request", { status: 400 }) };
  }
  const model =
    raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { model?: unknown }).model === "string"
      ? (raw as { model: string }).model
      : null;
  if (!model) return { ok: false, response: new Response("media model required", { status: 400 }) };
  const endpointModelIds = isImageCreate ? allowedModelIds.image : allowedModelIds.video;
  if (!endpointModelIds.includes(model)) {
    const refusal = new OpenRouterMediaPolicyError(
      403,
      "media model not allowed",
      MEDIA_POLICY_REASONS.modelNotOffered(isImageCreate ? "image" : "video", model),
    );
    return { ok: false, response: mediaPolicyRefusal(refusal, scope.sessionId) };
  }
  if (!resolvePolicy) {
    return {
      ok: false,
      response: Response.json({ error: { code: "IMAGE_POLICY_UNAVAILABLE" } }, { status: 503 }),
    };
  }
  let policy: OpenRouterMediaPolicy;
  try {
    policy = await resolvePolicy({ ...scope, operation: isImageCreate ? "image_create" : "video_create", model });
  } catch (error) {
    return { ok: false, response: mediaPolicyRefusal(error, scope.sessionId) };
  }

  if (!policy.videoAllowed && isVideoCreate) {
    return { ok: false, response: new Response("cursor video not allowed", { status: 403 }) };
  }

  if (!isImageCreate) return { ok: true, imageAdmissionInput: null };

  const rawCount = (raw as { n?: unknown }).n;
  const imageCount = rawCount === undefined ? 1 : rawCount;
  if (!Number.isInteger(imageCount) || typeof imageCount !== "number" || imageCount < 1) {
    return { ok: false, response: new Response("invalid image count", { status: 400 }) };
  }
  return {
    ok: true,
    imageAdmissionInput: {
      sandboxName: scope.sandboxName,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      model,
      imageCount,
    },
  };
}
