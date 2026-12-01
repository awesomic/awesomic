/**
 * Parse the result envelope from mcp__imagegen__generate_image.
 *
 * The MCP server returns one text content part with a JSON body. Two
 * shapes are possible:
 *   - n=1: { url, image_id, model, ... } — single image
 *   - n>1: { variants: [{ url, image_id, ... }], model, requested_n,
 *           returned_n, total_cost_usd, partial_errors? } — variant batch
 *
 * Providers may pass `output` through as the full MCP envelope, as structured
 * MCP content, or already unwrapped to the result object. We handle each shape
 * at this boundary so preview consumers only see validated image payloads.
 */

import * as v from "valibot";

const VariantSchema = v.object({
  url: v.string(),
  image_id: v.string(),
  path: v.optional(v.string()),
  size_bytes: v.optional(v.number()),
  cost_usd: v.optional(v.number()),
  created_at: v.optional(v.string()),
});

const VariantsPayloadSchema = v.object({
  variants: v.array(VariantSchema),
  model: v.optional(v.string()),
  requested_n: v.optional(v.number()),
  returned_n: v.optional(v.number()),
  total_cost_usd: v.optional(v.number()),
  partial_errors: v.optional(v.array(v.string())),
});

/**
 * n=1 generate_image and every edit_image call return a single image
 * envelope: `{ url, image_id, model, ... }` (no `variants` field). Same
 * result shapes as the variant batch — string / bare parts / MCP envelope /
 * structured content / unwrapped object — handled by extractPayload below.
 */
const SingleImageSchema = v.object({
  url: v.string(),
  image_id: v.string(),
  path: v.optional(v.string()),
  size_bytes: v.optional(v.number()),
  model: v.optional(v.string()),
  cost_usd: v.optional(v.number()),
  created_at: v.optional(v.string()),
});

export type ImagegenVariant = v.InferOutput<typeof VariantSchema>;
export type ImagegenVariantsPayload = v.InferOutput<typeof VariantsPayloadSchema>;
export type ImagegenSingleImage = v.InferOutput<typeof SingleImageSchema>;

/** Returns the first `{ type: "text", text }` body from a content-parts array. */
function textFromParts(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null;
  for (const part of parts as Array<Record<string, unknown>>) {
    if (part?.type === "text" && typeof part.text === "string") return part.text;
  }
  return null;
}

/**
 * Extracts the inner result payload. Providers persist these shapes:
 *   - string — SDK already unwrapped to the inner text
 *   - bare content-parts array `[{ type: "text", text }]` — what the
 *     Anthropic / agent_sdk backend persists for `tool_result.output`
 *   - MCP envelope `{ content: [{ type: "text", text }] }`
 *   - Codex structured MCP envelope `{ structured_content: {...} }`
 *   - already-unwrapped result object
 */
function extractPayload(output: unknown): unknown {
  if (typeof output === "string") return parseJson(output);
  if (!output || typeof output !== "object") return null;

  const fromBareArray = textFromParts(output);
  if (fromBareArray !== null) return parseJson(fromBareArray);

  const record = output as Record<string, unknown>;
  const fromContent = textFromParts(record.content);
  if (fromContent !== null) return parseJson(fromContent);

  for (const key of ["structuredContent", "structured_content"] as const) {
    const structured = record[key];
    if (structured !== undefined) {
      return typeof structured === "string" ? parseJson(structured) : structured;
    }
  }

  return output;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Returns the parsed variants payload if the output describes one, else null. */
export function parseImagegenVariants(output: unknown): ImagegenVariantsPayload | null {
  const parsed = extractPayload(output);
  const result = v.safeParse(VariantsPayloadSchema, parsed);
  return result.success && result.output.variants.length > 0 ? result.output : null;
}

/**
 * Returns the parsed single-image payload if the output describes one image,
 * else null. A variant batch (`{ variants: [...] }`) and error/refusal
 * envelopes (no `url`) both return null so callers can route them elsewhere.
 */
export function parseImagegenSingleImage(output: unknown): ImagegenSingleImage | null {
  const parsed = extractPayload(output);
  if (parsed && typeof parsed === "object" && "variants" in (parsed as Record<string, unknown>)) return null;
  const result = v.safeParse(SingleImageSchema, parsed);
  return result.success ? result.output : null;
}
