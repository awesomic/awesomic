const VENDOR_TOKENS = /\b(?:OpenRouter|Anthropic)\b[:\s]*/gi;
const SUPPORT_CODE_NOISE = /\s*support codes?:[\s\d,]+/gi;
// Provider error bodies can echo the request: an inline image, a signed image
// URL, the auth header, or a key. None of it may reach a chat, a log, or Sentry.
// The patterns match plain text; JSON string escapes are decoded first, and a
// backslash left by a body nested deeper than the decode bound stays inside
// the redacted span instead of splitting it.
const DATA_URI = /\bdata:[\w.+-]+\/[\w.+-]+[^\s"']*/gi;
const URL_WITH_QUERY = /\bhttps?:\/\/[^\s"'<>?]+\?[^\s"'<>]*/gi;
const BASE64_RUN = /[A-Za-z0-9+/]{120,}={0,2}/g;
const BEARER_TOKEN = /\bBearer\s+[^\s"',;]+/gi;
const API_KEY = /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{15,}/g;
// A request input shorter than this is too generic to replace safely.
const REQUEST_INPUT_MIN_CHARS = 8;
// A provider body nested as a JSON string inside another body is escaped once
// per level; decoding repeats up to MAX_DECODE_PASSES levels, bounded for a hostile input.
// A surrogate pair (an emoji written ASCII-only) is matched as one escape so
// both halves decode together; a lone half is left as written. `\b` and `\f`
// are not decoded: only tab, newline and CR are ever produced as controls.
const JSON_STRING_ESCAPE =
  /\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\(u[0-9a-fA-F]{4}|[\\/"nrt])/g;
const JSON_ESCAPE_CONTROL: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };
const MAX_DECODE_PASSES = 3;

/** Longest generation error any caller shows or logs. */
export const GENERATION_ERROR_MAX_CHARS = 300;

/**
 * What the failed request sent: its prompt, notes and image references. It is
 * required so a new caller cannot forget it; a job that sends no user text
 * passes []. A nested list (e.g. reference URLs) is read one level deep, and
 * entries that are not strings are skipped.
 */
export type GenerationRequestInputs = readonly unknown[];

/**
 * Decode one level of JSON string escapes (`\u0026`, `\/`, `\"`, `\\`, `\n`).
 * A `\uXXXX` that stands for a control character other than tab or newline, or
 * for half of a surrogate pair, stays as written: the text is stored in a
 * Postgres text column, which rejects NUL, and a lone surrogate is not a char.
 */
function decodeJsonStringEscapesOnce(text: string): string {
  return text.replace(
    JSON_STRING_ESCAPE,
    (match, high: string | undefined, low: string | undefined, sequence: string) => {
      if (high && low) return String.fromCharCode(Number.parseInt(high, 16), Number.parseInt(low, 16));
      if (!sequence.startsWith("u")) return JSON_ESCAPE_CONTROL[sequence] ?? sequence;
      const code = Number.parseInt(sequence.slice(1), 16);
      const isControl = code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
      const isSurrogate = code >= 0xd800 && code <= 0xdfff;
      return isControl || isSurrogate ? match : String.fromCharCode(code);
    },
  );
}

/**
 * Decode JSON string escapes so an escaped echo of a URL, data URI or prompt
 * matches the same patterns and inputs as a plain one. A provider body nested
 * as a JSON string inside another body is escaped once per level, so decoding
 * repeats to a fixed point, bounded for a hostile input. Exact request inputs
 * are redacted at every level, because a prompt that itself contains a
 * backslash matches its echo only at the level where that echo is intact.
 */
function decodeAndRedactRequestInputs(text: string, requestInputs: GenerationRequestInputs): string {
  const inputs = usableRequestInputs(requestInputs);
  let current = redactRequestInputs(text, inputs);
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    const next = decodeJsonStringEscapesOnce(current);
    if (next === current) break;
    current = redactRequestInputs(next, inputs);
  }
  return current;
}

function redactEchoedSecrets(text: string): string {
  return text
    .replace(DATA_URI, "[data URI]")
    .replace(URL_WITH_QUERY, "[URL]")
    .replace(BASE64_RUN, "[base64]")
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .replace(API_KEY, "[redacted]");
}

/**
 * The request inputs worth matching, longest first. Nested lists are read one
 * level deep and entries that are not strings (an absent optional field, a
 * JSONB value of another type) are skipped here, so callers pass their fields
 * as they are.
 */
function usableRequestInputs(requestInputs: GenerationRequestInputs): string[] {
  return requestInputs
    .flat()
    .filter((input): input is string => typeof input === "string")
    .map((input) => input.trim())
    .filter((input) => input.length >= REQUEST_INPUT_MIN_CHARS)
    .sort((a, b) => b.length - a.length);
}

/** Replace exact echoes of the request's own prompt and image references. */
function redactRequestInputs(text: string, inputs: readonly string[]): string {
  let redacted = text;
  for (const input of inputs) {
    redacted = redacted.split(input).join("[request input]");
  }
  return redacted;
}

function capLength(text: string): string {
  return text.length <= GENERATION_ERROR_MAX_CHARS ? text : `${text.slice(0, GENERATION_ERROR_MAX_CHARS - 1)}…`;
}

/**
 * Make a provider's own rejection text safe to show the agent and to log while
 * keeping its words: JSON string escapes are decoded, then exact echoes of the
 * request's prompt and image references, data URIs, URLs with a query string,
 * long base64, tokens and keys are replaced, and the result is capped at
 * GENERATION_ERROR_MAX_CHARS. Unlike sanitizeGenerationError it never swaps the
 * text for a fixed message, because the exact reason is the point. Returns ""
 * when nothing is left. Applying it twice gives the same result for a body
 * escaped up to MAX_DECODE_PASSES levels deep; the worker re-applies it anyway.
 */
export function redactGenerationError(raw: string, requestInputs: GenerationRequestInputs): string {
  const redacted = redactEchoedSecrets(decodeAndRedactRequestInputs((raw ?? "").trim(), requestInputs));
  return capLength(redacted.replace(/\s{2,}/g, " ").trim());
}

/**
 * Turn a raw generation error into a short message that is safe to show and
 * log. Known failure shapes get a fixed, actionable message; anything else keeps
 * its own words without vendor names, echoes of the request's own inputs,
 * echoed secrets, or data URIs, capped at
 * GENERATION_ERROR_MAX_CHARS. Applying it twice gives the same result for a
 * body escaped up to MAX_DECODE_PASSES levels deep.
 */
export function sanitizeGenerationError(raw: string, jobType: string, requestInputs: GenerationRequestInputs): string {
  const text = redactEchoedSecrets(decodeAndRedactRequestInputs((raw ?? "").trim(), requestInputs));
  const lower = text.toLowerCase();

  if (
    lower.includes("interests of third-party content") ||
    lower.includes("content policy") ||
    lower.includes("content_policy") ||
    lower.includes("moderation") ||
    lower.includes("flagged") ||
    lower.includes("safety system")
  ) {
    return "This prompt was rejected by the content filter. Try rephrasing — avoid copyrighted characters, brands, or real people.";
  }

  if (
    lower.includes("no image data") ||
    lower.includes("no image was generated") ||
    lower.includes("did not return an image")
  ) {
    return "No image came back — this usually means the prompt was declined (often copyrighted characters, brands, or real people). Try rephrasing.";
  }

  if (lower.includes("rate limit") || lower.includes("too many requests") || /\b429\b/.test(lower)) {
    return "The service is busy right now. Wait a moment, then retry.";
  }

  if (lower.includes("timed out") || lower.includes("timeout")) {
    return "Generation took too long and timed out. Try again.";
  }

  if (lower.includes("unsupported_video_model_input")) {
    return "This model does not support the connected video inputs. Pick a compatible model or remove the unsupported keyframe/reference connection.";
  }

  if (lower.includes("resolution") && (lower.includes("invalidparameter") || lower.includes("not valid"))) {
    return "The selected video model does not support that resolution for this mode. Use a supported model preset or lower the output resolution, then retry.";
  }

  const stripped = text.replace(SUPPORT_CODE_NOISE, "").replace(VENDOR_TOKENS, "");
  const cleaned = stripped
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s:–-]+/, "")
    .trim();

  if (cleaned.length === 0) {
    return jobType === "image" ? "Image generation failed — try again." : "Video generation failed — try again.";
  }
  if (stripped === text) return capLength(cleaned);
  return capLength(cleaned.charAt(0).toUpperCase() + cleaned.slice(1));
}
