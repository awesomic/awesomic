/**
 * OpenRouter API client for image generation.
 * Uses the model-declared OpenRouter image or chat completions endpoint.
 */

import { type GenerationRequestInputs, redactGenerationError } from "@/queue/video-error-messages.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import {
  heldAnswerLost,
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_REPLAYED_HEADER,
  MEDIA_REQUEST_RESULT_EXPIRED,
  MediaAnswerLostError,
  mediaRequestReplayErrorCode,
} from "@/sandbox/proxy/media-request-replay-contract.ts";
import { DEFAULT_IMAGE_GEN_MODEL } from "@/shared/config.ts";
import type { AspectRatio, ImageStyle } from "@/shared/index.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody, readableResponseBody } from "../broker-response.ts";
import { resolveWireAspectRatio } from "./image-aspect-ratio.ts";
import { fitRequestedImageSize, type ImagePixelSizeRules, type ImageSizeAdjustment } from "./image-pixel-size.ts";
import { error as stderrError, info as stderrInfo, warn as stderrWarn } from "./log-helpers.ts";
import {
  CURSOR_FREE_IMAGE_RESPONSE_MODALITIES,
  IMAGE_GEN_MODELS,
  type MediaModelCatalogEntry,
} from "./model-catalog.ts";
import { OpenRouterResponseError, openRouterErrorEnvelope } from "./openrouter-error-envelope.ts";
import { resolveGenerationCostUsd } from "./openrouter-generation-cost.ts";
import { buildImagesApiRequest, OPENROUTER_IMAGES_PATH, parseImagesApiResponse } from "./openrouter-images-api.ts";
import { isBrokeredOpenRouterBaseUrl, StudioMediaRefusalError, studioMediaRefusal } from "./studio-media-refusal.ts";

const log = {
  info: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrInfo(msg, { component: "openrouter-client", ...extra }),
  warn: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrWarn(msg, { component: "openrouter-client", ...extra }),
  error: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrError(msg, { component: "openrouter-client", ...extra }),
};

/** Request parameters for image generation. */
export interface ImageGenerateParams {
  prompt: string;
  aspect_ratio: AspectRatio;
  style?: ImageStyle;
  /**
   * Optional reference images (URLs or data URIs). Sent as additional
   * multimodal parts so the model can use them as style / subject / brand
   * anchors. Single most effective lever for brand-coherent output —
   * "look like this" beats 500 words of style prose.
   */
  reference_images?: string[];
  /**
   * Optional explicit size hint (e.g. "1024x1024", "1920x1080", "1080x1920").
   * Models that declare `pixelSize` rules receive it as the Images API pixel
   * size, fitted to those rules; FLUX.2 receives it in image_config.size; the
   * others get it appended to the prompt text.
   */
  size?: string;
}

/** Request parameters for image editing. */
export interface ImageEditParams {
  image_url: string;
  instruction: string;
  /**
   * Optional alpha mask URL/data URI. White pixels = regions to regenerate,
   * black pixels = preserve byte-identical. Lets the user mark exactly what
   * to change instead of baking red strokes into the source RGB.
   */
  mask_url?: string;
}

/** Raw response from OpenRouter API. */
export interface OpenRouterResponse {
  id: string;
  choices: Array<{
    message: {
      content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
      /** Gemini image models return images in a separate `images` array */
      images?: Array<{ type: string; image_url?: { url: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** Actual USD cost charged by OpenRouter — present by default since usage accounting is auto-enabled. */
    cost?: number;
    /** True when the request ran under BYOK; `cost` is then OpenRouter's surcharge only. */
    is_byok?: boolean;
  };
}

/** Parsed result from image generation. */
export interface ImageGenerationResult {
  image_data: string;
  model: string;
  /** Actual USD cost from OpenRouter response, or undefined if not returned. */
  cost_usd: number | undefined;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /** Set when the model's pixel-size rules changed the requested size before sending. */
  size_adjusted?: ImageSizeAdjustment;
}

/** Configuration for the OpenRouter client. */
export interface OpenRouterConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  baseUrl: string;
  /** Initial backoff delay before first retry. Defaults to INITIAL_DELAY_MS. Tests pass 0 to skip waits. */
  initialDelayMs?: number;
}

const DEFAULT_CONFIG: Partial<OpenRouterConfig> = {
  model: DEFAULT_IMAGE_GEN_MODEL,
  // Why 45s (was 60s): real working models (gemini-3-pro-image,
  // gemini-3.1-flash-image) return in 25-35s on cold start. 45s
  // gives 50% headroom while keeping the bad-model failure cycle short:
  // 45s timeout × 2 attempts (MAX_RETRIES=1, was 2) = 90s/call max,
  // vs the previous 60 × 3 = 180s. With ui_designer maxTurns=8 and a
  // broken model, this caps dead-waiting at 720s instead of 1440s.
  timeoutMs: 45_000,
  baseUrl: "https://openrouter.ai/api/v1",
};

// ---------------------------------------------------------------------------
// Per-model request shapes
// ---------------------------------------------------------------------------

/** Output modality OpenRouter can be asked for via the `modalities` field. */
export type ImageOutputModality = "image" | "text";

/**
 * How a request body carries the prompt and the aspect-ratio/size hint.
 * `multimodal` sends a content array (text plus any image parts) and hints
 * sizing in the prompt text; `image_config` sends the prompt as a plain string
 * and sizing in the `image_config` object.
 */
export type ImageRequestBodyShape = "multimodal" | "image_config" | "images_api";

export interface ImageModelRequestSpec {
  /** Exactly the modalities the model's OpenRouter endpoints can emit. */
  modalities: readonly ImageOutputModality[];
  body: ImageRequestBodyShape;
  /** Whether `edit_image` may target this model. */
  supportsEdit: boolean;
  /** Images API `output_format`; only models that accept the field declare it (FLUX 3 rejects it). */
  outputFormat?: "png";
  /**
   * Present when the Images API `size` may carry pixel dimensions: the rules a
   * requested size is fitted to before sending. FLUX 3 takes resolution tiers
   * instead, so it declares none.
   */
  pixelSize?: ImagePixelSizeRules;
  /**
   * The `aspect_ratio` values the model accepts. Declared exactly when the body
   * sends `aspect_ratio` as a field (`images_api`, `image_config`); a
   * `multimodal` body carries the ratio as prompt text, which no model rejects.
   * Source: the accepted list in OpenRouter's 400 body for the route Studio
   * actually calls (for FLUX.2, the chat image_config answer, which takes 4:5 and
   * 5:4 although `GET /api/v1/images/models` omits them), intersected with
   * Studio's `AspectRatio`.
   */
  aspectRatios?: readonly AspectRatio[];
}

const IMAGE_AND_TEXT: readonly ImageOutputModality[] = CURSOR_FREE_IMAGE_RESPONSE_MODALITIES;
const IMAGE_ONLY: readonly ImageOutputModality[] = ["image"];

const MULTIMODAL_IMAGE_AND_TEXT: ImageModelRequestSpec = {
  modalities: IMAGE_AND_TEXT,
  body: "multimodal",
  supportsEdit: true,
};

const MULTIMODAL_IMAGE_ONLY: ImageModelRequestSpec = {
  modalities: IMAGE_ONLY,
  body: "multimodal",
  supportsEdit: true,
};

/**
 * OpenAI's custom-size limits for GPT Image 2 / 2.5: OpenRouter answers a
 * violation with 400 "Invalid size '1920x1080'. Width and height must both be
 * divisible by 16." or "... exceeds the current pixel budget" (3840x3840).
 * 8,294,400 pixels is 3840x2160.
 */
const GPT_IMAGE_PIXEL_SIZE: ImagePixelSizeRules = {
  multipleOf: 16,
  maxEdge: 3840,
  maxAspectRatio: 3,
  minPixels: 655_360,
  maxPixels: 8_294_400,
};

/** OpenAI via OpenRouter: "aspect_ratio: not supported. Accepted: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9, auto". */
const GPT_IMAGE_ASPECT_RATIOS: readonly AspectRatio[] = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];

/** Black Forest Labs: every Studio ratio except `1.91:1` (FLUX 3 on /images and FLUX.2 in image_config alike). */
const FLUX_ASPECT_RATIOS: readonly AspectRatio[] = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
];

const GPT_IMAGES_API: ImageModelRequestSpec = {
  modalities: IMAGE_ONLY,
  body: "images_api",
  supportsEdit: true,
  outputFormat: "png",
  pixelSize: GPT_IMAGE_PIXEL_SIZE,
  aspectRatios: GPT_IMAGE_ASPECT_RATIOS,
};

const IMAGE_CONFIG_SIZED: ImageModelRequestSpec = {
  modalities: IMAGE_ONLY,
  body: "image_config",
  supportsEdit: false,
  aspectRatios: FLUX_ASPECT_RATIOS,
};

/**
 * OpenRouter rejects a request whose `modalities` name an output the model's
 * endpoints cannot produce — `bytedance-seed/seedream-4.5` answers
 * `404 No endpoints found that support the requested output modalities` for
 * `["image","text"]` and 200 with an image for `["image"]`. Vendor prefixes do
 * not predict this, so every catalog model declares its shape here.
 */
const IMAGE_MODEL_REQUEST_SPECS: Readonly<Record<string, ImageModelRequestSpec>> = {
  "google/gemini-nano-banana-2.1": MULTIMODAL_IMAGE_AND_TEXT,
  "google/gemini-3.1-flash-image": MULTIMODAL_IMAGE_AND_TEXT,
  "google/gemini-3-pro-image": MULTIMODAL_IMAGE_AND_TEXT,
  "google/gemini-3.1-flash-lite-image": MULTIMODAL_IMAGE_AND_TEXT,
  "openai/gpt-image-2.5-sunburst": GPT_IMAGES_API,
  "openai/gpt-image-2.5-flare": GPT_IMAGES_API,
  "openai/gpt-5-image": MULTIMODAL_IMAGE_AND_TEXT,
  "openai/gpt-5-image-mini": MULTIMODAL_IMAGE_AND_TEXT,
  "bytedance-seed/seedream-5-0-flash": MULTIMODAL_IMAGE_ONLY,
  "bytedance-seed/seedream-4.5": MULTIMODAL_IMAGE_ONLY,
  // OpenRouter refuses FLUX 3 on /chat/completions ("use the /api/v1/images
  // endpoint"). It rejects `output_format` and pixel `size`, so shape comes from
  // aspect_ratio alone. Generate-only: edits measured 30–235s, over the 45s
  // product timeout.
  "black-forest-labs/flux-3-image": {
    modalities: IMAGE_ONLY,
    body: "images_api",
    supportsEdit: false,
    aspectRatios: FLUX_ASPECT_RATIOS,
  },
  "black-forest-labs/flux.2-max": IMAGE_CONFIG_SIZED,
  "black-forest-labs/flux.2-klein-4b": IMAGE_CONFIG_SIZED,
  // Retired Google preview aliases, still resolvable while IMAGE_GEN_MODEL
  // values in deployed environments migrate to the GA ids.
  "google/gemini-3.1-flash-image-preview": MULTIMODAL_IMAGE_AND_TEXT,
  "google/gemini-3-pro-image-preview": MULTIMODAL_IMAGE_AND_TEXT,
};

/**
 * Shape assumed for an id that is not in the catalog. Image-only output is the
 * safe guess: every image endpoint can emit it, while `["image","text"]` 404s
 * on the ones that cannot emit text.
 */
export const DEFAULT_IMAGE_MODEL_REQUEST_SPEC: ImageModelRequestSpec = MULTIMODAL_IMAGE_ONLY;

/**
 * Ids with a declared request shape, including the retired preview aliases.
 * Named contract for the cross-catalog test that keeps this registry covering
 * every model the MCP tool advertises.
 */
export const IMAGE_MODEL_REQUEST_SPEC_IDS: readonly string[] = Object.keys(IMAGE_MODEL_REQUEST_SPECS);

export function resolveImageModelRequestSpec(model: string): ImageModelRequestSpec {
  return IMAGE_MODEL_REQUEST_SPECS[model] ?? DEFAULT_IMAGE_MODEL_REQUEST_SPEC;
}

/** The advertised models `edit_image` can target, in catalog order. */
export const IMAGE_EDIT_MODELS: readonly MediaModelCatalogEntry[] = IMAGE_GEN_MODELS.filter(
  (entry) => resolveImageModelRequestSpec(entry.id).supportsEdit,
);

function buildAspectRatioHint(aspectRatio: AspectRatio): string {
  const ratioMap: Partial<Record<AspectRatio, string>> = {
    "1:1": "square (1:1 aspect ratio)",
    "16:9": "widescreen landscape (16:9 aspect ratio)",
    "9:16": "portrait/vertical (9:16 aspect ratio)",
    "4:3": "standard landscape (4:3 aspect ratio)",
    "2:3": "portrait (2:3 aspect ratio)",
    "3:2": "landscape (3:2 aspect ratio)",
    "3:4": "portrait (3:4 aspect ratio)",
    "4:5": "portrait (4:5 aspect ratio, IG portrait)",
    "5:4": "landscape (5:4 aspect ratio)",
    "21:9": "ultrawide (21:9 aspect ratio)",
    "1.91:1": "wide landscape (1.91:1 aspect ratio, FB/LinkedIn ad)",
  };
  return ratioMap[aspectRatio] ?? `${aspectRatio} aspect ratio`;
}

function buildStyleHint(style?: ImageStyle): string {
  if (!style) return "";
  const styleMap: Record<ImageStyle, string> = {
    photo: "photorealistic style",
    illustration: "illustration/drawn style",
    "3d": "3D rendered style",
    flat: "flat design/minimalist style",
  };
  return `, ${styleMap[style]}`;
}

function buildGeneratePrompt(params: ImageGenerateParams): string {
  const aspectHint = buildAspectRatioHint(params.aspect_ratio);
  const styleHint = buildStyleHint(params.style);
  const sizeHint = params.size ? `, target resolution ${params.size}` : "";
  const refHint =
    params.reference_images && params.reference_images.length > 0
      ? ` Use the attached reference image${params.reference_images.length > 1 ? "s" : ""} as a style and composition anchor — match palette, mood, framing, and brand language.`
      : "";
  return `Generate an image: ${params.prompt}. Image should be ${aspectHint}${styleHint}${sizeHint}.${refHint}`;
}

function buildEditPrompt(params: ImageEditParams): string {
  const maskHint = params.mask_url
    ? " A binary alpha mask is also attached — white pixels mark the region to regenerate, black pixels MUST stay byte-identical to the source. Do not modify anything outside the white mask area."
    : "";
  // The source image travels as an attached image part. Interpolating
  // params.image_url here would re-send a resolved data URI as prompt text and
  // bill the whole base64 blob a second time.
  return `Edit the attached image: ${params.instruction}.${maskHint}`;
}

/**
 * Thrown when the upstream image model refuses a prompt instead of returning
 * bytes. Carries the surfaced refusal text so the MCP wrapper
 * can pass a recovery hint back to the agent — silent fallthrough to a
 * generic "no image data" error makes the agent conclude the service is
 * down and stop calling `generate_image` entirely.
 *
 * Caught a regression on 2026-05-04:
 * 15+ image prompts returned text-only refusals, the agent gave
 * up after attempt 0 and embedded picsum.photos placeholders.
 */
export class ImageModelRefusalError extends Error {
  readonly kind = "model_refusal" as const;
  readonly refusalText: string;
  readonly hint: string;

  constructor(refusalText: string) {
    // Not cut here: a refusal can quote the prompt, and every consumer redacts
    // the request's own inputs before capping. A cut inside that quote would
    // stop it matching the prompt exactly and let the rest through.
    const trimmed = refusalText.trim();
    super(`Image model refused prompt: ${trimmed}`);
    this.name = "ImageModelRefusalError";
    this.refusalText = trimmed;
    this.hint = REFUSAL_HINT;
  }
}

const REFUSAL_HINT =
  "The upstream image model refused this prompt. Use a substantially different prompt, a staged asset, " +
  "or a non-generated visual treatment.";

/**
 * Heuristic: text content that looks like a model refusal rather than image
 * bytes. This intentionally avoids local subject/policy lists; it only
 * classifies the provider's own refusal-shaped response.
 */
function looksLikeImageModelRefusal(text: string): boolean {
  if (!text || text.length < 10) return false;
  const lower = text.toLowerCase();
  if (/^i (can't|cannot|am unable to|won't|will not) (generate|create) images\.?$/.test(lower.trim())) {
    return false;
  }

  const refusalVerbs = [
    "i can't",
    "i cannot",
    "i'm unable",
    "i am unable",
    "i won't",
    "i will not",
    "unable to generate",
    "unable to create",
    "can't generate",
    "cannot generate",
    "cannot create",
    "i'm not able",
    "i am not able",
    "decline to",
    "refuse to",
    "won't be able to",
  ];
  return refusalVerbs.some((v) => lower.includes(v));
}

/**
 * Pull every text fragment out of a response so refusal detection can
 * concatenate them. Gemini sometimes splits a refusal across multiple
 * `content` parts.
 */
function collectResponseText(response: OpenRouterResponse): string {
  const firstChoice = response.choices[0];
  if (!firstChoice) return "";
  const content = firstChoice.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Extract base64 image data from OpenRouter response.
 * The response may contain inline base64 data URIs in the content.
 */
function extractImageData(response: OpenRouterResponse): string {
  const firstChoice = Array.isArray(response.choices) ? response.choices[0] : undefined;
  if (!firstChoice) {
    throw new Error("No choices in OpenRouter response");
  }

  // Check message.images array first (Gemini image models use this)
  const images = firstChoice.message.images;
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img.type === "image_url" && img.image_url?.url) {
        return img.image_url.url;
      }
    }
  }

  const content = firstChoice.message.content;

  // Handle array content (multimodal response)
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "image_url" && part.image_url?.url) {
        return part.image_url.url;
      }
    }
    // Fall back to text content that might contain base64
    for (const part of content) {
      if (part.type === "text" && part.text) {
        const match = part.text.match(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/);
        if (match) {
          return match[0];
        }
      }
    }
  }

  if (typeof content === "string") {
    const match = content.match(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/);
    if (match) {
      return match[0];
    }
    // If content itself looks like pure base64
    if (/^[A-Za-z0-9+/=]{100,}$/.test(content.trim())) {
      return `data:image/png;base64,${content.trim()}`;
    }
  }

  // No image bytes anywhere — distinguish upstream model refusal from
  // a generic "service returned nothing" so the MCP layer can hand a
  // recovery hint to the agent rather than a vague "service unavailable".
  const allText = collectResponseText(response);
  if (looksLikeImageModelRefusal(allText)) {
    throw new ImageModelRefusalError(allText);
  }

  throw new Error("No image data found in OpenRouter response");
}

// ---------------------------------------------------------------------------
// Retry configuration
// ---------------------------------------------------------------------------

// Why 1 (was 2): combined with the 45s per-attempt cap above, one retry
// is enough to absorb provider cold starts while keeping the bad-model
// failure cycle short. The agent's own retry loop (orchestrator
// step-supervisor) is the real escape hatch for deeper outages.
const MAX_RETRIES = 1;
const INITIAL_DELAY_MS = 5_000;
const BACKOFF_FACTOR = 2;
const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * How many times one logical request asks the broker again while its first
 * attempt is still running there. Each ask waits up to the broker's bound
 * (~25 s), so this covers the slowest image call seen in production.
 */
const MAX_IN_PROGRESS_ASKS = 15;
const IN_PROGRESS_DELAY_MS = 2_000;

/** The broker has not handed this key's answer over yet; asking again pays nothing. */
class MediaRequestInProgressError extends Error {
  constructor() {
    super("The image request is still running on Studio's media broker");
    this.name = "MediaRequestInProgressError";
  }
}

/**
 * The broker answered this image request once (and may have charged for it),
 * but the answer was lost on its way back and Studio has no copy to hand over.
 */
export const IMAGE_RESULT_EXPIRED_ERROR =
  "This image may already have been generated and charged, but the connection dropped before it arrived and Studio has no copy of it to hand over. Generate it again only if it is still needed — that is a new generation and a new charge.";

/** Reads the broker's keyed-request answer from a non-2xx image response, if it is one. */
function throwIfMediaReplayRejection(response: Response, raw: string, replay: boolean): void {
  if (response.status === 409 || response.status === 410) {
    const code = mediaRequestReplayErrorCode(parseBrokerResponseBody(response, raw));
    if (code === MEDIA_REQUEST_IN_PROGRESS) throw new MediaRequestInProgressError();
    if (code === MEDIA_REQUEST_RESULT_EXPIRED) throw new Error(IMAGE_RESULT_EXPIRED_ERROR);
  }
  if (!replay) return;
  // A replay request cannot pay, so a busy or briefly unavailable broker (429,
  // 5xx) is asked again within the bounded in-progress asks. Any other refusal
  // (an old broker refuses the method) means no answer can be handed over.
  if (response.status === 429 || response.status >= 500) throw new MediaRequestInProgressError();
  throw new Error(IMAGE_RESULT_EXPIRED_ERROR);
}

/** The client's own timeout fired before any answer arrived; the request may still be running upstream. */
class ImageRequestTimedOutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageRequestTimedOutError";
  }
}

/** One attempt of a logical request: its key, and whether it only asks for a lost answer again. */
interface KeyedAttempt {
  key: string;
  replay: boolean;
}

/**
 * Method, headers and body of one attempt. A replay request carries the same
 * key and no body, so no broker can turn it into a second paid create.
 */
function keyedRequestInit(
  attempt: KeyedAttempt,
  headers: Record<string, string>,
  body: string,
): Pick<RequestInit, "method" | "headers" | "body"> {
  const keyed = { ...headers, [MEDIA_REQUEST_KEY_HEADER]: attempt.key };
  if (attempt.replay) return { method: MEDIA_REQUEST_REPLAY_METHOD, headers: keyed };
  return { method: "POST", headers: { ...keyed, "Content-Type": "application/json" }, body };
}

/**
 * Run one logical image request: one key for every attempt, so the broker pays
 * upstream at most once however many times the answer is lost on the way back.
 * A lost answer is asked for again only after the broker confirmed it holds the
 * key (MEDIA_REQUEST_KEY_HELD_HEADER), and from then on only with replay
 * requests, which the broker answers from what it kept and never sends upstream.
 */
async function runImageRequest(
  label: "generation" | "edit",
  mergedConfig: OpenRouterConfig,
  requestInputs: GenerationRequestInputs,
  attemptOnce: (attempt: KeyedAttempt) => Promise<ImageGenerationResult>,
): Promise<ImageGenerationResult> {
  const attempt: KeyedAttempt = { key: crypto.randomUUID(), replay: false };
  const initialDelayMs = mergedConfig.initialDelayMs ?? INITIAL_DELAY_MS;
  let retries = 0;
  let inProgressAsks = 0;
  for (;;) {
    try {
      return await attemptOnce({ ...attempt });
    } catch (error) {
      // Once the broker holds the key — a lost held answer, an in-progress
      // answer, or a brokered request that timed out while it may be running —
      // every later ask is a replay request, never a post an older broker could pay for.
      if (
        error instanceof MediaAnswerLostError ||
        error instanceof MediaRequestInProgressError ||
        (error instanceof ImageRequestTimedOutError && isBrokeredOpenRouterBaseUrl(mergedConfig.baseUrl))
      )
        attempt.replay = true;
      if (error instanceof MediaRequestInProgressError && inProgressAsks < MAX_IN_PROGRESS_ASKS) {
        inProgressAsks++;
        log.warn(`Image ${label} still running on the broker; asking again`, { ask: inProgressAsks });
        await sleep(Math.min(initialDelayMs, IN_PROGRESS_DELAY_MS));
        continue;
      }
      const retryable = isRetryable(error) || error instanceof MediaAnswerLostError;
      if (!retryable || retries >= MAX_RETRIES) {
        if (retries > 0) {
          log.error(`Image ${label} failed after retries`, {
            attempts: retries + 1,
            error: logSafeImageError(error, requestInputs),
          });
        }
        throw error;
      }
      log.warn(`Image ${label} attempt failed (will retry)`, {
        attempt: retries + 1,
        error: logSafeImageError(error, requestInputs),
      });
      retries++;
      const delayMs = initialDelayMs * BACKOFF_FACTOR ** (retries - 1);
      log.warn(`Retrying image ${label}`, { attempt: retries, max_retries: MAX_RETRIES, delay_ms: delayMs });
      await sleep(delayMs);
    }
  }
}

/** Returns true if the error is retryable (timeout or 5xx). */
function isRetryable(error: unknown): boolean {
  // Model refusals are deterministic given the prompt — retrying
  // the same prompt wastes 45s + cost and earns the same refusal. Bubble
  // up immediately so the MCP wrapper can surface the recovery hint.
  if (error instanceof ImageModelRefusalError) return false;
  // Studio's own refusal says whether waiting helps: only "could not check
  // just now" (5xx) is worth the one retry; a spent budget or a disallowed
  // model refuses the same way every time.
  if (error instanceof StudioMediaRefusalError) return error.status >= 500;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  // An answer without a readable image never retries. A provider error sent
  // with HTTP 200 retries on 5xx and 429 — what the HTTP path retries for those
  // statuses — and otherwise falls through to the same message checks.
  if (error instanceof OpenRouterResponseError) {
    if (error.kind !== "provider_error") return false;
    if (error.status >= 500 || error.status === 429) return true;
  }
  if (error instanceof Error) {
    const msg = error.message;
    // 5xx server errors
    if (/OpenRouter API error \(5\d\d\)/.test(msg)) return true;
    // Rate limit (429) — worth retrying after backoff
    if (msg.includes("rate limit")) return true;
    // Timeout message from our own throw
    if (msg.includes("timed out")) return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Request body builders (one per declared body shape)
// ---------------------------------------------------------------------------

type ImageContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

function buildMultimodalRequestBody(
  prompt: string,
  params: ImageGenerateParams,
  config: OpenRouterConfig,
  spec: ImageModelRequestSpec,
) {
  const content: ImageContentPart[] = [{ type: "text", text: prompt }];
  if (params.reference_images) {
    for (const url of params.reference_images) {
      if (typeof url === "string" && url.length > 0) {
        content.push({ type: "image_url", image_url: { url } });
      }
    }
  }
  return {
    model: config.model,
    modalities: spec.modalities,
    messages: [{ role: "user", content }],
  };
}

function buildImageConfigRequestBody(
  params: ImageGenerateParams,
  config: OpenRouterConfig,
  spec: ImageModelRequestSpec,
) {
  const imageConfig: Record<string, string> = {
    aspect_ratio: resolveWireAspectRatio(config.model, spec, params.aspect_ratio),
  };
  if (params.size) imageConfig.size = params.size;
  return {
    model: config.model,
    modalities: spec.modalities,
    messages: [{ role: "user", content: params.prompt }],
    image_config: imageConfig,
  };
}

// ---------------------------------------------------------------------------
// Cost resolution
// ---------------------------------------------------------------------------

// generate_image is on the agent-facing hot path and the image bytes are
// already in hand before cost is resolved, so cap the inline-miss lookup
// tightly — the worker-side flat fallback covers anything slower. Async video
// (minutes) keeps the helper's default budget.
const IMAGE_COST_LOOKUP_MAX_ATTEMPTS = 2;
const IMAGE_COST_LOOKUP_TIMEOUT_MS = 4_000;

/**
 * The real USD cost of a generation. OpenRouter embeds `usage.cost` in the
 * response by default; when it is missing — or under BYOK, where the inline
 * value is only OpenRouter's surcharge — look it up authoritatively by
 * generation id rather than recording the understated number. Returns
 * undefined only when neither a trustworthy inline cost nor the lookup is
 * available, so the worker-side flagged flat fallback applies as a last resort.
 */
async function resolveImageCostUsd(data: OpenRouterResponse, config: OpenRouterConfig): Promise<number | undefined> {
  return resolveGenerationCostUsd(
    { reported: data.usage?.cost, isByok: data.usage?.is_byok === true, generationId: data.id },
    {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      maxAttempts: IMAGE_COST_LOOKUP_MAX_ATTEMPTS,
      timeoutMs: IMAGE_COST_LOOKUP_TIMEOUT_MS,
    },
  );
}

/**
 * Read a success-status image answer once for both body shapes. OpenRouter's
 * error envelope can arrive with HTTP 200 and is read first; any other answer
 * without an image becomes an OpenRouterResponseError carrying the body's
 * shape for the log. A model's refusal text stays an ImageModelRefusalError.
 */
async function readImageResponse(
  response: Response,
  spec: ImageModelRequestSpec,
): Promise<{ data: OpenRouterResponse; imageData: string }> {
  const raw = parseBrokerResponseBody(response, await response.text());
  if (isBrokerResponseFailure(raw)) throw new Error(`OpenRouter API error (${response.status}): ${raw.message}`);
  const providerError = openRouterErrorEnvelope(raw, response.status);
  if (providerError) throw providerError;
  const data = spec.body === "images_api" ? parseImagesApiResponse(raw, response.status) : (raw as OpenRouterResponse);
  try {
    return { data, imageData: extractImageData(data) };
  } catch (error) {
    if (error instanceof ImageModelRefusalError || !(error instanceof Error)) throw error;
    throw new OpenRouterResponseError(error.message, { kind: "no_image", httpStatus: response.status, raw });
  }
}

/** Log fields for an image answer that carried no usable image: never its values. */
function responseErrorLogFields(error: unknown): Record<string, unknown> {
  return error instanceof OpenRouterResponseError
    ? { error_kind: error.kind, http_status: error.httpStatus, response_shape: error.responseShape }
    : {};
}

// ---------------------------------------------------------------------------
// Single fetch attempt
// ---------------------------------------------------------------------------

/**
 * An image error for the log: a provider body can echo the request, so the
 * request's own prompt and image references are redacted with any echoed secret.
 */
function logSafeImageError(error: unknown, requestInputs: GenerationRequestInputs): string {
  return redactGenerationError(error instanceof Error ? error.message : String(error), requestInputs);
}

function generateRequestInputs(params: ImageGenerateParams): GenerationRequestInputs {
  return [params.prompt, ...(params.reference_images ?? [])];
}

function editRequestInputs(params: ImageEditParams): GenerationRequestInputs {
  return [params.instruction, params.image_url, params.mask_url];
}

async function fetchImageOnce(
  requestedParams: ImageGenerateParams,
  mergedConfig: OpenRouterConfig,
  attempt: KeyedAttempt,
): Promise<ImageGenerationResult> {
  const spec = resolveImageModelRequestSpec(mergedConfig.model);
  const fittedSize = fitRequestedImageSize(requestedParams.size, spec.pixelSize);
  const params = fittedSize.adjusted ? { ...requestedParams, size: fittedSize.size } : requestedParams;
  if (fittedSize.adjusted) {
    log.info("imagegen size adjusted", {
      model: mergedConfig.model,
      requested: fittedSize.adjusted.requested,
      used: fittedSize.adjusted.used,
    });
  }
  const body =
    spec.body === "images_api"
      ? buildImagesApiRequest(
          spec,
          mergedConfig.model,
          buildGeneratePrompt(params),
          params.reference_images,
          params.aspect_ratio,
          params.size,
        )
      : spec.body === "image_config"
        ? buildImageConfigRequestBody(params, mergedConfig, spec)
        : buildMultimodalRequestBody(buildGeneratePrompt(params), params, mergedConfig, spec);

  const controller = new AbortController();
  const timeoutMs = mergedConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();

  log.info("imagegen call", { model: mergedConfig.model, body_shape: spec.body, timeout_ms: timeoutMs });

  try {
    const response = await fetch(
      `${mergedConfig.baseUrl}${spec.body === "images_api" ? OPENROUTER_IMAGES_PATH : "/chat/completions"}`,
      {
        ...keyedRequestInit(
          attempt,
          {
            Authorization: `Bearer ${mergedConfig.apiKey}`,
            ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID),
          },
          JSON.stringify(body),
        ),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      const raw = await response.text().catch(() => null);
      throwIfMediaReplayRejection(response, raw ?? "", attempt.replay);
      const refusal = raw === null ? null : studioMediaRefusal(response, raw, mergedConfig.baseUrl);
      if (refusal) throw refusal;
      const errorBody = raw === null ? "Unknown error" : readableResponseBody(response, raw);
      log.warn("imagegen non-2xx", {
        model: mergedConfig.model,
        status: response.status,
        duration_ms: Date.now() - start,
      });
      if (response.status === 429) {
        throw new Error(`OpenRouter rate limit exceeded: ${errorBody}`);
      }
      throw new Error(`OpenRouter API error (${response.status}): ${errorBody}`);
    }

    const { data, imageData } = await readImageResponse(response, spec).catch((error: unknown) => {
      throw heldAnswerLost(response, error) ?? error;
    });
    log.info("imagegen ok", {
      model: mergedConfig.model,
      duration_ms: Date.now() - start,
      cost_usd: data.usage?.cost,
      // The broker answered a retry from the first attempt: no new generation.
      ...(response.headers.get(MEDIA_REQUEST_REPLAYED_HEADER) === "1" ? { replayed: true } : {}),
    });

    return {
      image_data: imageData,
      model: mergedConfig.model,
      cost_usd: await resolveImageCostUsd(data, mergedConfig),
      usage: {
        prompt_tokens: data.usage?.prompt_tokens ?? 0,
        completion_tokens: data.usage?.completion_tokens ?? 0,
        total_tokens: data.usage?.total_tokens ?? 0,
      },
      ...(fittedSize.adjusted ? { size_adjusted: fittedSize.adjusted } : {}),
    };
  } catch (error) {
    const durationMs = Date.now() - start;
    if (error instanceof DOMException && error.name === "AbortError") {
      log.warn("imagegen timeout", { model: mergedConfig.model, duration_ms: durationMs, timeout_ms: timeoutMs });
      throw new ImageRequestTimedOutError(
        `OpenRouter request timed out after ${timeoutMs}ms (model: ${mergedConfig.model})`,
      );
    }
    log.warn("imagegen error", {
      model: mergedConfig.model,
      duration_ms: durationMs,
      error: logSafeImageError(error, generateRequestInputs(params)),
      ...responseErrorLogFields(error),
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Call OpenRouter API for image generation with retry + exponential backoff.
 * Retries on timeout and 5xx errors (handles Gemini cold start).
 * Does NOT retry on 4xx errors (invalid prompt, etc.).
 */
export async function generateImage(
  params: ImageGenerateParams,
  config: OpenRouterConfig,
): Promise<ImageGenerationResult> {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config };
  return runImageRequest("generation", mergedConfig, generateRequestInputs(params), (attempt) =>
    fetchImageOnce(params, mergedConfig, attempt),
  );
}

// ---------------------------------------------------------------------------
// Single fetch attempt for image editing
// ---------------------------------------------------------------------------

async function fetchEditOnce(
  prompt: string,
  imageUrl: string,
  mergedConfig: OpenRouterConfig,
  spec: ImageModelRequestSpec,
  requestInputs: GenerationRequestInputs,
  attempt: KeyedAttempt,
  maskUrl?: string,
): Promise<ImageGenerationResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), mergedConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const content: ImageContentPart[] = [
    { type: "text", text: prompt },
    { type: "image_url", image_url: { url: imageUrl } },
  ];
  if (maskUrl) content.push({ type: "image_url", image_url: { url: maskUrl } });

  try {
    const response = await fetch(
      `${mergedConfig.baseUrl}${spec.body === "images_api" ? OPENROUTER_IMAGES_PATH : "/chat/completions"}`,
      {
        ...keyedRequestInit(
          attempt,
          {
            Authorization: `Bearer ${mergedConfig.apiKey}`,
            ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID),
          },
          JSON.stringify(
            spec.body === "images_api"
              ? buildImagesApiRequest(spec, mergedConfig.model, prompt, maskUrl ? [imageUrl, maskUrl] : [imageUrl])
              : { model: mergedConfig.model, modalities: spec.modalities, messages: [{ role: "user", content }] },
          ),
        ),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      const raw = await response.text().catch(() => null);
      throwIfMediaReplayRejection(response, raw ?? "", attempt.replay);
      const refusal = raw === null ? null : studioMediaRefusal(response, raw, mergedConfig.baseUrl);
      if (refusal) throw refusal;
      const errorBody = raw === null ? "Unknown error" : readableResponseBody(response, raw);
      if (response.status === 429) {
        throw new Error(`OpenRouter rate limit exceeded: ${errorBody}`);
      }
      throw new Error(`OpenRouter API error (${response.status}): ${errorBody}`);
    }

    const { data, imageData } = await readImageResponse(response, spec).catch((error: unknown) => {
      throw heldAnswerLost(response, error) ?? error;
    });

    return {
      image_data: imageData,
      model: mergedConfig.model,
      cost_usd: await resolveImageCostUsd(data, mergedConfig),
      usage: {
        prompt_tokens: data.usage?.prompt_tokens ?? 0,
        completion_tokens: data.usage?.completion_tokens ?? 0,
        total_tokens: data.usage?.total_tokens ?? 0,
      },
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ImageRequestTimedOutError(`OpenRouter request timed out after ${mergedConfig.timeoutMs}ms`);
    }
    log.warn("imagegen edit error", {
      model: mergedConfig.model,
      error: logSafeImageError(error, [prompt, ...requestInputs]),
      ...responseErrorLogFields(error),
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Call OpenRouter API for image editing with retry + exponential backoff.
 */
export async function editImage(params: ImageEditParams, config: OpenRouterConfig): Promise<ImageGenerationResult> {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config };
  const spec = resolveImageModelRequestSpec(mergedConfig.model);

  if (!spec.supportsEdit) {
    // Refused before any spend and never swapped for another model: it may be
    // the model the user picked, so the user chooses. A person reads this too
    // (Video Studio image jobs), so it names no substitute and coaches no agent.
    throw new Error(`Image editing is not supported by ${mergedConfig.model}: it only generates images.`);
  }

  const prompt = buildEditPrompt(params);
  return runImageRequest("edit", mergedConfig, editRequestInputs(params), (attempt) =>
    fetchEditOnce(prompt, params.image_url, mergedConfig, spec, editRequestInputs(params), attempt, params.mask_url),
  );
}
