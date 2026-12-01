/**
 * Encoded-aware secret redactor for the DigitalOcean runtime (RFC Security +
 * line 756). Applied at BOTH boundaries before anything durable is written: log
 * lines AND every `runtime_events` payload. The existing prefix-only redactors
 * (codex/adapter.ts) miss DO PATs and every ENCODED form, which is the gap this
 * closes.
 *
 * Two layers:
 *   1. VALUE-matching — given the set of currently-live secret values (DO PAT,
 *      runtime/bootstrap tokens, model keys), mask each value AND its base64,
 *      base64url, percent-encoded, and JSON-escaped renderings. This is the
 *      reliable layer; prefix patterns alone cannot catch an encoded secret.
 *   2. STRUCTURE sweep (defence-in-depth for unknown/leaked secrets) — known
 *      secret prefixes (dop_v1_, sk-, sbx_, rt_), Bearer headers, PEM blocks, and
 *      `*TOKEN*=`/`*SECRET*=` env-dump lines.
 *
 * This redactor is part of the DO runtime module and is NOT a shared helper
 * (§14 — vendor-internal): callers in the runtime code own applying the
 * structure sweep. Known-value encoding is shared with personal-provider
 * transcript redaction so both durable boundaries cover the same forms.
 *
 * Caller contract: redact AFTER reassembling chunked output, never per-chunk, so
 * a secret straddling two log chunks cannot slip through.
 */

import { redactKnownSecretForms } from "@/shared/redact-known-secret-forms.ts";

const SECRET_MASK = "[REDACTED_SECRET]";
const GENERIC_MASK = "[REDACTED]";

const STRUCTURE_PATTERNS: Array<{ re: RegExp; mask: string }> = [
  // DigitalOcean Personal Access Token.
  { re: /\bdop_v1_[A-Za-z0-9]{32,}/g, mask: "[REDACTED_DO_PAT]" },
  // OpenAI / Anthropic style keys.
  { re: /\bsk-[A-Za-z0-9._-]{12,}/g, mask: "[REDACTED_SK]" },
  // Stripe keys use an UNDERSCORE, so the sk- (hyphen) pattern above misses them.
  // sk_/rk_/pk_ carry a live|test infix (secret, restricted, publishable); whsec_
  // webhook signing secrets are base64ish with NO infix, so match them separately.
  { re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, mask: "[REDACTED_STRIPE]" },
  { re: /\bwhsec_[A-Za-z0-9]{16,}/g, mask: "[REDACTED_STRIPE]" },
  // GitHub tokens. The GitHub Agent Tool PAT rides the agent environment
  // (GH_TOKEN + the git credential helper), so a bare value can reach a log
  // line with no `KEY=` prefix for the generic sweep below to anchor on.
  // Classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained (github_pat_) forms.
  { re: /\b(?:github_pat_[A-Za-z0-9_]{16,}|gh[pousr]_[A-Za-z0-9]{16,})/g, mask: "[REDACTED_GITHUB]" },
  // Sandbox + runtime bearer tokens.
  { re: /\bsbx_[A-Za-z0-9._=-]{8,}/g, mask: "[REDACTED_SBX]" },
  { re: /\brt_[A-Za-z0-9._=-]{8,}/g, mask: "[REDACTED_RT]" },
  // Authorization: Bearer <token>.
  { re: /Bearer\s+[A-Za-z0-9._~+/=-]+/gi, mask: "Bearer [REDACTED]" },
  // PEM private/cert blocks (multi-line).
  { re: /-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, mask: "[REDACTED_PEM]" },
  // printenv / process-dump lines whose KEY names a secret. ("PAT" is omitted —
  // it is a substring of innocuous vars like PATH; DO PAT values are caught by
  // the dop_v1_ pattern above.) Case-insensitive (`i`) with lowercase-allowing
  // char classes so lowercase dumps (`my_secret=…`, `password=…`) are caught too;
  // the `$1` backreference keeps the original KEY name, masking only the value.
  // The `(?!\[REDACTED)` lookahead skips a value an EARLIER pattern already
  // masked, so a specific label (e.g. `token=[REDACTED_DO_PAT]`) is preserved
  // instead of being flattened to a generic `[REDACTED]`.
  {
    re: /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|API_?KEY|PASSWORD|CREDENTIAL|_KEY)[A-Za-z0-9_]*)=(?!\[REDACTED)\S+/gi,
    mask: "$1=[REDACTED]",
  },
];

/**
 * Redact a single string. `knownSecrets` are the live secret values to value-match
 * (with their encodings); the structure sweep then catches unknown secret shapes.
 */
export function redactRuntimeSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let out = redactKnownSecretForms(input, knownSecrets, SECRET_MASK);
  for (const { re, mask } of STRUCTURE_PATTERNS) {
    out = out.replace(re, mask);
  }
  return out;
}

/**
 * Deep-redact every string leaf of a `runtime_events` payload (object/array/
 * scalar) before it is persisted. Keys are left intact; only values are masked.
 */
export function redactRuntimeEventPayload(payload: unknown, knownSecrets: readonly string[] = []): unknown {
  if (typeof payload === "string") return redactRuntimeSecrets(payload, knownSecrets);
  if (Array.isArray(payload)) return payload.map((v) => redactRuntimeEventPayload(v, knownSecrets));
  if (payload && typeof payload === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload)) out[k] = redactRuntimeEventPayload(v, knownSecrets);
    return out;
  }
  return payload;
}

export const __testing = { GENERIC_MASK, SECRET_MASK };
