// worker-engine/src/sandbox/proxy/openrouter-llm-request.ts
//
// Request boundary for the OpenRouter LLM broker (/proxy/llm-openrouter). The
// broker pays OpenRouter with the host key, and the token it accepts lives in
// an environment model-authored shell commands can read. So the request body is
// parsed once here and must (a) name a model Studio runs on OpenCode, and (b)
// ask OpenRouter for usage accounting, so the broker always sees what the
// request cost and can bill it (usage-capture.ts → sandbox_llm_usage).

import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { readSensitiveJsonBody } from "@/api/utils.ts";
import { WorkerError } from "@/shared/errors.ts";

/**
 * Upstream model tokens the broker forwards: every OpenCode row in Studio's
 * capability catalog, including retired replay rows. A turn and its fusion
 * children can only select from these rows, and each is priced in the
 * pricing table.
 */
const OPENROUTER_LLM_ALLOWED_MODEL_IDS: ReadonlySet<string> = new Set(
  CAPABILITY_ROWS.filter((row) => row.provider === "opencode").map((row) => row.token),
);

/**
 * Largest chat-completions body the broker reads. The body is buffered to be
 * checked, so it needs a ceiling far below the server's 2 GiB upload limit. A
 * full 1M-token OpenCode context is a few MB of JSON; the rest is headroom for
 * inline screenshots in the conversation.
 */
export const OPENROUTER_LLM_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/** OpenRouter's request switch that returns `usage` (incl. `cost`) on the response. */
const OPENROUTER_USAGE_ACCOUNTING = { include: true } as const;

export type OpenRouterLlmRequestResult =
  | Readonly<{ ok: true; body: string }>
  | Readonly<{ ok: false; response: Response }>;

/** Validate and normalize one POST chat-completions body. */
export async function prepareOpenRouterLlmRequest(req: Request): Promise<OpenRouterLlmRequestResult> {
  let body: Record<string, unknown>;
  try {
    // Declared and streamed size are both capped before anything is parsed.
    body = await readSensitiveJsonBody(req, { maxBytes: OPENROUTER_LLM_MAX_REQUEST_BYTES });
  } catch (error) {
    const status = error instanceof WorkerError && error.statusCode < 500 ? error.statusCode : 400;
    return { ok: false, response: new Response("invalid model request", { status }) };
  }
  // `models` is OpenRouter's fallback list: it would route past `model` to any
  // id it names, so the single pinned `model` is the only accepted shape.
  if (typeof body.model !== "string" || !OPENROUTER_LLM_ALLOWED_MODEL_IDS.has(body.model) || "models" in body) {
    return { ok: false, response: new Response("model not allowed", { status: 403 }) };
  }
  return { ok: true, body: JSON.stringify({ ...body, usage: OPENROUTER_USAGE_ACCOUNTING }) };
}
