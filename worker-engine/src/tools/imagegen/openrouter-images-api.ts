import { z } from "zod";
import { isPaddedBase64 } from "@/shared/base64.ts";
import type { AspectRatio } from "@/shared/index.ts";
import { resolveWireAspectRatio } from "./image-aspect-ratio.ts";
import { isPixelImageSize } from "./image-pixel-size.ts";
import { describeShape, warn } from "./log-helpers.ts";
import type { ImageModelRequestSpec, OpenRouterResponse } from "./openrouter-client.ts";
import { OpenRouterResponseError } from "./openrouter-error-envelope.ts";

/** OpenRouter's dedicated image endpoint, relative to the configured /api/v1 base. */
export const OPENROUTER_IMAGES_PATH = "/images";

/** Generation and editing use the same endpoint; edits carry input_references. */
export function buildImagesApiRequest(
  spec: Pick<ImageModelRequestSpec, "outputFormat" | "pixelSize" | "aspectRatios">,
  model: string,
  prompt: string,
  references: readonly string[] = [],
  aspectRatio?: AspectRatio,
  size?: string,
) {
  if (references.length > 16) throw new Error("The Images API accepts at most 16 reference images");
  // Only an exact pixel size replaces aspect_ratio; a tier ("2K", "auto") sets
  // resolution alone and goes out beside it, as before.
  const sendsSize = Boolean(size && spec.pixelSize);
  const pixelSize = sendsSize && size && isPixelImageSize(size) ? size : undefined;
  return {
    model,
    prompt,
    n: 1,
    ...(spec.outputFormat ? { output_format: spec.outputFormat } : {}),
    // OpenRouter treats an explicit pixel size as authoritative and rejects a
    // mismatched aspect_ratio beside it with 400; a fitted size can differ from
    // the nominal ratio by a few pixels, so send the shape exactly once.
    ...(aspectRatio && !pixelSize ? { aspect_ratio: resolveWireAspectRatio(model, spec, aspectRatio) } : {}),
    ...(sendsSize ? { size } : {}),
    ...(references.length
      ? {
          input_references: references.map((url) => ({ type: "image_url", image_url: { url } })),
        }
      : {}),
  };
}

const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

// Usage is accounting only, so each field is read on its own: the documented
// nulls read as absent, and a field of the wrong type is dropped alone, keeping
// a valid `cost` beside a broken token count. A usage that is not an object is
// dropped with a warn. Neither costs the person an image that was already
// generated and billed.
const tokenCount = z.number().int().nonnegative().catch(0);
const usageSchema = z.object({
  prompt_tokens: tokenCount,
  completion_tokens: tokenCount,
  total_tokens: tokenCount,
  cost: z.number().nonnegative().optional().catch(undefined),
  is_byok: z.boolean().optional().catch(undefined),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One `data[]` item as a data URI, or why Studio cannot read it. OpenRouter omits `media_type` only
 * "if the format could not be determined", so PNG — what Studio requests —
 * stands in. SVG (vectorization models only) and undocumented types are named.
 */
function readImage(item: unknown, index: number): { url: string } | { problem: string } {
  const at = `data[${index}]`;
  if (!isRecord(item)) return { problem: `${at} is not an object` };
  if (typeof item.b64_json !== "string") return { problem: `${at}.b64_json is not a string` };
  const base64 = item.b64_json;
  if (base64.length === 0) return { problem: `${at}.b64_json is empty` };
  if (!isPaddedBase64(base64)) return { problem: `${at}.b64_json is not base64` };
  const mediaType = item.media_type ?? "image/png";
  if (!IMAGE_MEDIA_TYPES.includes(mediaType as ImageMediaType)) {
    const named = typeof mediaType === "string" ? `"${mediaType.slice(0, 40)}"` : `of type ${typeof mediaType}`;
    return { problem: `${at}.media_type ${named} is not PNG, JPEG or WebP` };
  }
  return { url: `data:${mediaType};base64,${base64}` };
}

/**
 * Validate the provider payload once and adapt it to the existing image/cost
 * consumers. A body without a readable image throws an
 * OpenRouterResponseError that names what was wrong and carries the body's
 * shape for the log; the client reads OpenRouter's error envelope first.
 */
export function parseImagesApiResponse(raw: unknown, httpStatus = 200): OpenRouterResponse {
  const items = isRecord(raw) && Array.isArray(raw.data) ? raw.data : [];
  if (items.length === 0) {
    throw new OpenRouterResponseError("OpenRouter Images API did not return an image and gave no reason", {
      kind: "no_image",
      httpStatus,
      raw,
    });
  }
  // Studio asks for one image (n: 1); with several, the readable ones are kept.
  const read = items.map(readImage);
  const urls = read.flatMap((image) => ("url" in image ? [image.url] : []));
  const [first] = read;
  if (urls.length === 0 && first && "problem" in first) {
    throw new OpenRouterResponseError(`OpenRouter Images API returned an image Studio cannot read: ${first.problem}`, {
      kind: "unreadable_image",
      httpStatus,
      raw,
    });
  }
  const usage = isRecord(raw) && raw.usage != null ? usageSchema.safeParse(raw.usage) : undefined;
  if (usage && !usage.success) {
    warn("imagegen Images API usage unreadable; image kept", {
      usage_shape: describeShape(isRecord(raw) ? raw.usage : undefined),
    });
  }
  return {
    // Images API has no generation id; never invent one for a cost lookup.
    id: "",
    choices: [
      {
        message: {
          content: "",
          images: urls.map((url) => ({ type: "image_url", image_url: { url } })),
        },
      },
    ],
    usage: usage?.success ? usage.data : undefined,
  };
}
