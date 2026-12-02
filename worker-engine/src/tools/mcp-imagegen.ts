/**
 * MCP Image Generation Tool Server.
 * Provides agents with image generation and editing via OpenRouter API.
 *
 * Tools:
 * - generate_image: generate an image from a text prompt
 * - edit_image: edit an existing image with instructions
 * - generate_video: generate a video from a text prompt
 *
 * Run: bun run src/tools/mcp-imagegen.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "../agent/capabilities/tool-argument-guide.ts";
import {
  type GenerationRequestInputs,
  redactGenerationError,
  sanitizeGenerationError,
} from "../queue/video-error-messages.ts";
import { ARTIFACT_PATHS } from "../shared/artifact-paths.ts";
import { DEFAULT_IMAGE_GEN_MODEL, DEFAULT_VIDEO_GEN_MODEL } from "../shared/config.ts";
import { serverProviderKey } from "../shared/server-provider-keys.ts";
import { CostTracker } from "./imagegen/cost-tracker.ts";
import { type ImageStorageConfig, type StoredImage, saveImage } from "./imagegen/image-storage.ts";
import { fitInlineImagesToRequest, resolveSendableImageReference } from "./imagegen/inline-image-fit.ts";
import {
  assertInlineImagesFitRequest,
  InvalidImageReferenceError,
  invalidImageReferenceToolPayload,
  redactImageReferenceForLog,
  SOMIC_TASK_TMPDIR_ENV,
} from "./imagegen/local-image-resolver.ts";
import { error, info, truncatedStack, warn } from "./imagegen/log-helpers.ts";
import {
  IMAGE_GEN_MODEL_IDS,
  IMAGE_GEN_MODELS,
  type MediaModelCatalogEntry,
  VIDEO_GEN_MODEL_IDS,
  VIDEO_GEN_MODELS,
} from "./imagegen/model-catalog.ts";
import type { ImageEditParams, ImageGenerateParams, OpenRouterConfig } from "./imagegen/openrouter-client.ts";
import { editImage, IMAGE_EDIT_MODELS, ImageModelRefusalError } from "./imagegen/openrouter-client.ts";
import type {
  OpenRouterVideoConfig,
  VideoGenerateParams,
  VideoGenerationFailureCategory,
  VideoGenerationFailureMetadata,
  VideoGenerationFailureStage,
  VideoGenerationResult,
} from "./imagegen/openrouter-video-client.ts";
import { generateVideo, getVideoGenerationFailureMetadata } from "./imagegen/openrouter-video-client.ts";
import {
  IMAGE_OUTPUT_DIRECTORY_RULES,
  InvalidImageOutputDirectoryError,
  invalidImageOutputDirectoryToolPayload,
  prepareImageOutputStorage,
} from "./imagegen/output-directory.ts";
import { type GeneratedVariant, runSingleGeneration, runVariantBatch } from "./imagegen/variant-batch.ts";
import { type StoredVideo, saveVideoData, type VideoStorageConfig } from "./imagegen/video-storage.ts";

const costTracker = new CostTracker();

/**
 * Image errors can carry a provider body that echoes the request (prompt,
 * image references, inline images, auth headers). The agent and the log get
 * the same sanitized, length-capped text the video path uses, with the
 * request's own inputs redacted.
 */
export function imageToolErrorPayload(rawMessage: string, requestInputs: GenerationRequestInputs): { error: string } {
  return { error: sanitizeGenerationError(rawMessage, "image", requestInputs) };
}

/**
 * A model refusal is the image model's own text reply and can quote the
 * prompt, a reference URL or an inline image. The agent and the log get its
 * words with the request's own inputs and echoed secrets redacted.
 */
export function modelRefusalToolPayload(refusal: ImageModelRefusalError, requestInputs: GenerationRequestInputs) {
  return {
    error: redactGenerationError(refusal.message, requestInputs),
    error_kind: refusal.kind,
    hint: refusal.hint,
    refusal_excerpt: redactGenerationError(refusal.refusalText, requestInputs),
    retry_strategy:
      "The upstream image model refused this prompt. Use a substantially different prompt, a staged asset, or a non-generated visual treatment.",
  };
}

// ---------------------------------------------------------------------------
// Config — parsed once at startup from env vars
// ---------------------------------------------------------------------------

/** OpenRouter's real API base. Overridden by OPENROUTER_BASE_URL when the MCP
 *  runs inside the sandbox, where it points at the host /proxy/openrouter broker. */
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * The agent-facing OpenRouter model catalog. The tool descriptions below, the
 * four image-prompting SKILL.md copies, and the env defaults must advertise the
 * same ids; `__tests__/image-prompting-skill-parity.test.ts` pins that agreement
 * so a provider skill tree cannot silently drift from the tool schema.
 */
export { DEFAULT_IMAGE_GEN_MODEL, DEFAULT_VIDEO_GEN_MODEL, IMAGE_GEN_MODEL_IDS, VIDEO_GEN_MODEL_IDS };

function describeModelChoices(models: readonly MediaModelCatalogEntry[]): string[] {
  const idWidth = Math.max(...models.map((entry) => entry.id.length));
  return models.map((entry) => `  - ${entry.id.padEnd(idWidth)}  (${entry.blurb})`);
}

interface ImagegenServerConfig {
  openrouterApiKey: string;
  openrouterBaseUrl: string;
  imageGenModel: string;
  videoGenModel: string;
}

function loadImagegenConfig(): ImagegenServerConfig {
  // This is the spawned MCP child: its env holds whatever the parent handed it (the real key on a
  // host run, a broker token in a sandbox), so the accessor reads that env and has no stored key.
  const openrouterApiKey = serverProviderKey("openrouter") ?? "";
  // In-sandbox runs set this to the host broker (https://<host>/proxy/openrouter/api/v1)
  // and pass the per-sandbox proxy token as OPENROUTER_API_KEY; the host swaps it
  // for the real key, which never enters the microVM.
  const openrouterBaseUrl = process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL;
  const imageGenModel = process.env.IMAGE_GEN_MODEL ?? DEFAULT_IMAGE_GEN_MODEL;
  const videoGenModel = process.env.VIDEO_GEN_MODEL ?? DEFAULT_VIDEO_GEN_MODEL;
  return { openrouterApiKey, openrouterBaseUrl, imageGenModel, videoGenModel };
}

const serverConfig = loadImagegenConfig();

type ChatMediaKind = "image" | "video";

/**
 * The turn's `IMAGE_GEN_MODEL` / `VIDEO_GEN_MODEL` is this chat's model: the
 * person's pick when the turn carried one, otherwise the operator default.
 * Either way it is not the agent's to trade for a "better" model; told it was a
 * server default, the agent silently overrode the person's pick.
 */
function describeChatMediaModel(kind: ChatMediaKind, modelId: string, choicesLabel: string): string[] {
  return [
    `This chat's ${kind} model is \`${modelId}\`. Leave \`model\` unset to use it.`,
    "Set `model` only when the person's message asks for a different model. Never switch on your own for quality, text rendering, photorealism or cost: if this model looks weak for the request, say so and let the person choose.",
    choicesLabel,
  ];
}

function describeChatMediaModelParam(kind: ChatMediaKind, modelId: string): string {
  return `Leave unset to use the chat's ${kind} model (\`${modelId}\`). Set an OpenRouter id only when the person's message asks for a different model.`;
}

/**
 * True when the OpenRouter base URL is the host sandbox broker (a `/proxy/…`
 * path) rather than openrouter.ai directly.
 */
export function isBrokeredBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).pathname.includes("/proxy/");
  } catch {
    return baseUrl.includes("/proxy/");
  }
}

export function resolveTaskWorkspaceCwd(
  env: Record<string, string | undefined> = process.env,
  fallback = process.cwd(),
): string {
  const configured = env.SOMIC_TASK_CWD?.trim();
  return configured ? configured : fallback;
}

/**
 * This turn's own temporary folder, as the host set it from the filesystem
 * policy. Absent (no policy, or a runtime that does not pass it) means image
 * references reach only the workspace: there is no fallback to `$TMPDIR` or
 * `/tmp`, which on a shared host belong to other chats too.
 */
export function resolveTaskTemporaryRoot(env: Record<string, string | undefined> = process.env): string | undefined {
  return env[SOMIC_TASK_TMPDIR_ENV]?.trim() || undefined;
}

/**
 * Build image storage config that saves images relative to the current
 * working directory (which the Agent SDK sets to artifacts/{runId}/{phase}).
 * Images land in `{cwd}/images/` so HTML can reference them as `images/…`.
 */
async function getImageStorageConfig(outputDir?: string): Promise<ImageStorageConfig> {
  return prepareImageOutputStorage(outputDir, resolveTaskWorkspaceCwd());
}

export async function prepareVideoOutputStorage(
  outputDir?: string,
  cwd = resolveTaskWorkspaceCwd(),
): Promise<VideoStorageConfig> {
  const prepared = await prepareImageOutputStorage(outputDir, cwd, ARTIFACT_PATHS.VIDEOS_DIR);
  return {
    storageDir: prepared.storageDir,
    baseUrl: prepared.baseUrl,
    workspaceRoot: prepared.workspaceRoot,
  };
}

function getOpenRouterConfig(modelOverride?: string): OpenRouterConfig {
  if (!serverConfig.openrouterApiKey) {
    throw new Error("OPENROUTER_API_KEY environment variable is required for image generation");
  }

  return {
    apiKey: serverConfig.openrouterApiKey,
    model: modelOverride && modelOverride.length > 0 ? modelOverride : serverConfig.imageGenModel,
    timeoutMs: 180_000,
    baseUrl: serverConfig.openrouterBaseUrl,
  };
}

export async function prepareGenerateImageParams(
  params: ImageGenerateParams,
  cwd = resolveTaskWorkspaceCwd(),
  temporaryRoot = resolveTaskTemporaryRoot(),
): Promise<ImageGenerateParams> {
  if (!params.reference_images || params.reference_images.length === 0) return params;
  const referenceImages = await Promise.all(
    params.reference_images.map((ref) =>
      resolveSendableImageReference(ref, {
        cwd,
        temporaryRoot,
        field: "reference_images",
      }),
    ),
  );
  const fitted = await fitInlineImagesToRequest(
    params.reference_images.map((input, index) => ({ input, url: referenceImages[index] ?? "" })),
  );
  assertInlineImagesFitRequest("reference_images", fitted);
  return { ...params, reference_images: fitted.map((ref) => ref.url) };
}

export async function prepareEditImageParams(
  params: ImageEditParams,
  cwd = resolveTaskWorkspaceCwd(),
  temporaryRoot = resolveTaskTemporaryRoot(),
): Promise<ImageEditParams> {
  const imageUrl = await resolveSendableImageReference(params.image_url, {
    cwd,
    temporaryRoot,
    field: "image_url",
  });
  const maskUrl = params.mask_url
    ? await resolveSendableImageReference(params.mask_url, {
        cwd,
        temporaryRoot,
        field: "mask_url",
        requirePng: true,
      })
    : undefined;
  assertInlineImagesFitRequest("image_url", [
    { input: params.image_url, url: imageUrl },
    ...(params.mask_url && maskUrl ? [{ input: params.mask_url, url: maskUrl }] : []),
  ]);
  return { ...params, image_url: imageUrl, mask_url: maskUrl };
}

export const imagegenServer = createStudioMcpServer({
  name: "awesomic-imagegen",
  version: "1.0.0",
});

export const IMAGE_OUTPUT_DIRECTORY_PARAMETER_DESCRIPTION = `Optional workspace-relative media directory (for example \`src/assets/img\` or \`public/media\`). ${IMAGE_OUTPUT_DIRECTORY_RULES} Empty values use the tool default: image tools use \`images/\`, while \`generate_video\` uses \`videos/\`.`;
export const GENERATE_VIDEO_OUTPUT_DIRECTORY_GUIDANCE =
  "When `output_dir` is omitted, generated videos are saved under `videos/`.";

export const IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA = z
  .string()
  .optional()
  .describe(IMAGE_OUTPUT_DIRECTORY_PARAMETER_DESCRIPTION);

/**
 * A model with no reference to pass sometimes sends `reference_images: [null]`
 * instead of leaving the field out. A null slot carries no reference, so it is
 * dropped here and the call proceeds as if that slot were never sent.
 */
export const REFERENCE_IMAGES_PARAMETER_SCHEMA = z
  .array(z.string().nullable())
  .max(3)
  .transform((refs) => refs.filter((ref): ref is string => ref !== null))
  .optional()
  .describe(
    "1–3 reference image URLs or local paths (returned by prior generate_image / edit_image calls, or paths under .studio/refs/imports/). Used as style + composition anchors. Omit the field when there is no reference.",
  );

export function buildGeneratedImagePayload(image: GeneratedVariant): GeneratedVariant & { workspace_path: string } {
  return { ...image, workspace_path: image.url };
}

export function buildGeneratedImageVariantsPayload(
  variants: readonly GeneratedVariant[],
  requestedN: number,
  partialErrors: readonly string[],
): {
  variants: Array<Omit<GeneratedVariant, "model"> & { workspace_path: string }>;
  model: string;
  requested_n: number;
  returned_n: number;
  total_cost_usd: number;
  partial_errors?: string[];
} {
  const firstVariant = variants[0];
  if (!firstVariant) throw new Error("generated image variants payload requires at least one image");

  const payload = {
    variants: variants.map(({ model: _model, ...variant }) => ({
      ...variant,
      workspace_path: variant.url,
    })),
    model: firstVariant.model,
    requested_n: requestedN,
    returned_n: variants.length,
    total_cost_usd: variants.reduce((sum, variant) => sum + variant.cost_usd, 0),
  };
  return partialErrors.length > 0 ? { ...payload, partial_errors: [...partialErrors] } : payload;
}

export function buildEditedImagePayload(
  storedImage: StoredImage,
  metadata: {
    model: string;
    costUsd: number;
    sourceImage: string;
    instruction: string;
  },
): {
  url: string;
  workspace_path: string;
  image_id: string;
  path: string;
  size_bytes: number;
  model: string;
  cost_usd: number;
  source_image: string;
  instruction: string;
  created_at: string;
} {
  return {
    url: storedImage.url,
    workspace_path: storedImage.url,
    image_id: storedImage.id,
    path: storedImage.path,
    size_bytes: storedImage.size_bytes,
    model: metadata.model,
    cost_usd: metadata.costUsd,
    source_image: metadata.sourceImage,
    instruction: metadata.instruction,
    created_at: storedImage.created_at,
  };
}

const generateImageSchema = {
  prompt: z
    .string()
    .describe(
      "Detailed description of the image to generate. Be specific about composition, style, colors, and subjects.",
    ),
  aspect_ratio: z
    .enum(["1:1", "16:9", "9:16", "4:3", "4:5", "2:3", "3:2", "3:4", "5:4", "21:9", "1.91:1"])
    .default("16:9")
    .describe(
      "Aspect ratio. Ad presets: 1:1 (IG square), 4:5 (IG portrait), 9:16 (story/reel), 1.91:1 (FB/LinkedIn link ad), 16:9 (hero/landscape). A model that does not take the ratio refuses the call before any spend and lists the ratios it takes; on a model that renders `size` as exact pixels, a WIDTHxHEIGHT `size` carries any shape instead.",
    ),
  style: z.enum(["photo", "illustration", "3d", "flat"]).optional().describe("Visual style of the image"),
  reference_images: REFERENCE_IMAGES_PARAMETER_SCHEMA,
  model: z.string().optional().describe(describeChatMediaModelParam("image", serverConfig.imageGenModel)),
  size: z
    .string()
    .optional()
    .describe(
      "Optional target resolution as WIDTHxHEIGHT, e.g. '1024x1024' (square), '1536x1024' (landscape), '1024x1536' (portrait), '2048x1152' (16:9 hero). GPT Image 2.5 renders exactly this pixel size after fitting it to its pixel limits; when the size had to change, the result's `size_adjusted` names the size used and why. FLUX.2 receives it as a size field; other models get it as a prompt hint.",
    ),
  n: z
    .union([z.literal(1), z.literal(2), z.literal(4)])
    .default(1)
    .describe(
      "Number of variants to generate in parallel. Default 1. Use 4 for first-shot creative work (ads, hero shots, brainstorm) so the user can pick the best — cost is Nx but accept-rate jumps from ~30% to ~85%, so net lower cost per shipped asset.",
    ),
  basename: z
    .string()
    .optional()
    .describe(
      "Short descriptive filename stem without an extension, for example `summer-campaign-hero`. It is sanitized to lowercase ASCII kebab-case; collisions receive `-2`, `-3`, and so on.",
    ),
  output_dir: IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA,
};

export const GENERATE_IMAGE_PARAM_NAMES: readonly string[] = Object.keys(generateImageSchema);

// Tool: generate_image
imagegenServer.tool(
  "generate_image",
  [
    "Generate an image from a text description, save it in the workspace (`images/` unless `output_dir` is set), and return its `workspace_path`.",
    "Keywords: picture, photo, illustration, logo, icon, hero image, banner, mockup, AI art, variants.",
    "Each call spends the user's credits (`n` variants cost n times): generate what the request needs, choosing `n` per its guidance; retrying a failed call is fine, but ask before images beyond the request.",
    "",
    "Always pass `basename` as a short descriptive name derived from the requested image, without a file extension (for example `summer-campaign-hero`).",
    "",
    "Use `reference_images` to attach 1–3 brand/style anchor images (URLs or local paths from prior turns / .studio/refs/imports/). This is the single biggest quality lever — one good reference beats 500 words of style prose.",
    "",
    ...describeChatMediaModel("image", serverConfig.imageGenModel, "Recognized ids:"),
    ...describeModelChoices(IMAGE_GEN_MODELS),
    "If the person says 'use nano banana pro', 'use chatgpt images', or 'use flux', map naturally to the right id.",
    "",
    "Completion contract for this tool:",
    "- Before claiming completion, verify that the returned `workspace_path` exists in the workspace.",
    "- Completion requires a successful tool result. If this call fails or returns no valid output path, report the failure truthfully and do not claim that an image was created.",
    "- Use only the listed or server-configured allowed model ids. If the server rejects a model, report that limitation truthfully instead of retrying with a different id or inventing an output path.",
  ].join("\n"),
  generateImageSchema,
  async ({ prompt, aspect_ratio, style, reference_images, model, size, n, basename, output_dir }) => {
    info("imagegen tool start", {
      tool: "generate_image",
      prompt: prompt.slice(0, 80),
      aspect_ratio,
      style,
      model,
      size,
      n,
      basename,
      output_dir,
      ref_count: reference_images?.length ?? 0,
    });
    const requestInputs = [prompt, ...(reference_images ?? [])];
    try {
      const storageConfig = await getImageStorageConfig(output_dir);
      const params = await prepareGenerateImageParams({ prompt, aspect_ratio, style, reference_images, size });
      const config = getOpenRouterConfig(model);

      if (n === 1) {
        const variant = await runSingleGeneration(params, config, storageConfig, costTracker, { basename });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...buildGeneratedImagePayload(variant),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const {
        variants,
        refusals,
        errors: otherErrors,
      } = await runVariantBatch(params, config, storageConfig, costTracker, n, { basename });

      // All variants refused — surface the refusal so the agent can rephrase.
      if (variants.length === 0 && refusals.length > 0) {
        const payload = modelRefusalToolPayload(refusals[0]!, requestInputs);
        warn("imagegen model refusal (all variants)", { refusal: payload.refusal_excerpt, n });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          isError: true,
        };
      }

      // All variants failed with non-refusal errors — bubble up the first.
      if (variants.length === 0) {
        const payload = imageToolErrorPayload(otherErrors[0] ?? "All image variants failed", requestInputs);
        error("imagegen tool failed (all variants)", { tool: "generate_image", n, error: payload.error });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          isError: true,
        };
      }

      // Partial or full success — return the variants we got. The chat UI
      // renders a picker; the agent should NOT auto-pick.
      const partialErrors = [
        ...refusals.map((refusal) => modelRefusalToolPayload(refusal, requestInputs).error),
        ...otherErrors.map((message) => imageToolErrorPayload(message, requestInputs).error),
      ];
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(buildGeneratedImageVariantsPayload(variants, n, partialErrors), null, 2),
          },
        ],
      };
    } catch (err) {
      if (err instanceof InvalidImageOutputDirectoryError) {
        error("imagegen invalid output directory", {
          tool: "generate_image",
          reason: err.reason,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(invalidImageOutputDirectoryToolPayload(err)) }],
          isError: true,
        };
      }
      if (err instanceof InvalidImageReferenceError) {
        error("imagegen invalid image reference", {
          tool: "generate_image",
          field: err.field,
          reason: err.reason,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(invalidImageReferenceToolPayload(err)) }],
          isError: true,
        };
      }
      if (err instanceof ImageModelRefusalError) {
        const payload = modelRefusalToolPayload(err, requestInputs);
        warn("imagegen model refusal", { refusal: payload.refusal_excerpt });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          isError: true,
        };
      }
      const payload = imageToolErrorPayload(
        err instanceof Error ? err.message : "Unknown image generation error",
        requestInputs,
      );
      // Without this log the prod failure mode is silent — the SDK only sees
      // the isError JSON below and the agent reads it as "service down" and
      // gives up. One run had 17 generate_image attempts and 0 saved
      // files, with zero `component:"imagegen"` log entries to diagnose.
      error("imagegen tool failed", {
        tool: "generate_image",
        prompt: prompt.slice(0, 80),
        error: payload.error,
        stack: truncatedStack(err),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload),
          },
        ],
        isError: true,
      };
    }
  },
);

const editImageSchema = {
  image_url: z
    .string()
    .describe(
      "URL or workspace path of the source image to edit, for example a `workspace_path` returned by generate_image.",
    ),
  instruction: z
    .string()
    .describe(
      "What changes to make to the image, for example 'replace the background with a sunny beach' or 'remove the cup on the left'. Be specific about modifications.",
    ),
  mask_url: z
    .string()
    .optional()
    .describe(
      "Optional binary alpha mask (URL or data URI). White pixels mark the region to regenerate, black pixels stay untouched. Use when the user annotated a region in the chat.",
    ),
  model: z.string().optional().describe(describeChatMediaModelParam("image", serverConfig.imageGenModel)),
  output_dir: IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA,
};

export const EDIT_IMAGE_PARAM_NAMES: readonly string[] = Object.keys(editImageSchema);

// Tool: edit_image
imagegenServer.tool(
  "edit_image",
  [
    "Edit an existing image with text instructions; the result is saved as a new file.",
    "Keywords: retouch, change background, remove object, inpaint, mask, restyle, recolor, fix part of an image.",
    "Each call spends the user's credits. For a brand-new image use generate_image.",
    "",
    "Pass `mask_url` (binary alpha PNG — white = regenerate, black = preserve) when the user annotated a specific region. The model is told the unmasked area MUST stay byte-identical. Without a mask the whole image is regenerated.",
    "",
    ...describeChatMediaModel("image", serverConfig.imageGenModel, "Models that can edit:"),
    ...describeModelChoices(IMAGE_EDIT_MODELS),
    "A generate-only model is refused before any spend. If the chat's image model cannot edit, tell the user and let them choose one of these instead of switching silently.",
    "",
    "Completion contract for this tool:",
    "- Editing preserves the original: this tool returns a new, distinct `workspace_path`. Never overwrite or move the source file yourself.",
    "- Before claiming completion, verify that the returned `workspace_path` exists in the workspace.",
    "- Completion requires a successful tool result. If this call fails or returns no valid output path, report the failure truthfully and do not claim that an image was edited.",
    "- Use only the listed or server-configured allowed model ids. If the server rejects a model, report that limitation truthfully instead of retrying with a different id or inventing an output path.",
  ].join("\n"),
  editImageSchema,
  async ({ image_url, instruction, mask_url, model, output_dir }) => {
    info("imagegen tool start", {
      tool: "edit_image",
      image_url: redactImageReferenceForLog(image_url),
      instruction: instruction.slice(0, 80),
      has_mask: Boolean(mask_url),
      mask_url: redactImageReferenceForLog(mask_url),
      model,
      output_dir,
    });
    try {
      const storageConfig = await getImageStorageConfig(output_dir);
      const editParams = await prepareEditImageParams({ image_url, instruction, mask_url });
      const config = getOpenRouterConfig(model);
      const editResult = await editImage(editParams, config);
      const storedImage = await saveImage(editResult.image_data, storageConfig);

      if (editResult.cost_usd == null) {
        warn("OpenRouter did not return usage.cost for edit_image", { model: editResult.model });
      }
      const costEntry = costTracker.record(editResult.model, editResult.cost_usd ?? 0);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              buildEditedImagePayload(storedImage, {
                model: editResult.model,
                costUsd: costEntry.cost_usd,
                sourceImage: redactImageReferenceForLog(image_url) ?? "<image-reference>",
                instruction,
              }),
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      if (err instanceof InvalidImageOutputDirectoryError) {
        error("imagegen invalid output directory", {
          tool: "edit_image",
          reason: err.reason,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(invalidImageOutputDirectoryToolPayload(err)) }],
          isError: true,
        };
      }
      if (err instanceof InvalidImageReferenceError) {
        error("imagegen invalid image reference", {
          tool: "edit_image",
          field: err.field,
          reason: err.reason,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(invalidImageReferenceToolPayload(err)) }],
          isError: true,
        };
      }
      const payload = imageToolErrorPayload(err instanceof Error ? err.message : "Unknown image edit error", [
        instruction,
        image_url,
        mask_url,
      ]);
      error("imagegen tool failed", {
        tool: "edit_image",
        image_url: redactImageReferenceForLog(image_url),
        instruction: instruction.slice(0, 80),
        mask_url: redactImageReferenceForLog(mask_url),
        error: payload.error,
        stack: truncatedStack(err),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload),
          },
        ],
        isError: true,
      };
    }
  },
);

function getOpenRouterVideoConfig(modelOverride?: string): OpenRouterVideoConfig {
  if (!serverConfig.openrouterApiKey) {
    throw new Error("OPENROUTER_API_KEY environment variable is required for video generation");
  }

  return {
    apiKey: serverConfig.openrouterApiKey,
    model: modelOverride && modelOverride.length > 0 ? modelOverride : serverConfig.videoGenModel,
    timeoutMs: 600_000,
    baseUrl: serverConfig.openrouterBaseUrl,
  };
}

export async function prepareGenerateVideoParams(
  params: VideoGenerateParams,
  firstFrame: string | undefined,
  cwd = resolveTaskWorkspaceCwd(),
  temporaryRoot = resolveTaskTemporaryRoot(),
): Promise<VideoGenerateParams> {
  if (firstFrame === undefined) return params;
  const firstFrameUrl = await resolveSendableImageReference(firstFrame, {
    cwd,
    temporaryRoot,
    field: "first_frame",
  });
  return { ...params, firstFrameUrl };
}

export function buildGeneratedVideoPayload(
  storedVideo: StoredVideo,
  genResult: VideoGenerationResult,
  costUsd: number | undefined,
): Record<string, unknown> {
  return {
    url: storedVideo.url,
    video_id: storedVideo.id,
    path: storedVideo.path,
    size_bytes: storedVideo.size_bytes,
    model: genResult.model,
    cost_usd: costUsd,
    duration_seconds: genResult.duration_seconds,
    openrouter_job_id: genResult.job_id,
    openrouter_generation_id: genResult.generation_id,
    submit_count: genResult.submit_count,
    poll_count: genResult.poll_count,
    created_at: storedVideo.created_at,
  };
}

type McpVideoFailureMetadata = Omit<VideoGenerationFailureMetadata, "stage" | "category"> & {
  stage: VideoGenerationFailureStage | "persist_artifact";
  category: VideoGenerationFailureCategory | "persistence";
};

/**
 * Failures that leave the provider's job collectable: Studio stopped waiting or
 * lost the connection, or could not save a finished video, while the provider
 * still holds the job. A job the provider ended (`terminal_status`) or answered
 * for with a refusal or unusable bytes is not listed, so it — and any category
 * added later — never invites a collect that cannot succeed.
 */
const COLLECTABLE_VIDEO_FAILURE_CATEGORIES: ReadonlySet<McpVideoFailureMetadata["category"]> = new Set([
  "timeout",
  "transport",
  "server_error",
  "rate_limit",
  "persistence",
]);

/**
 * What the agent is told to do with a job it can still collect. A poll that
 * stopped means the video may still be rendering; a later stage means the
 * provider finished it and only Studio's fetch or save failed.
 */
function collectVideoNextStep(jobId: string, stage: McpVideoFailureMetadata["stage"]): string {
  const state =
    stage === "poll"
      ? "The provider may still be making this video. To keep waiting for it"
      : "The provider finished this video but Studio could not fetch or save it. To get it";
  return (
    `${state}, call generate_video again with the same prompt and model and job_id ${JSON.stringify(jobId)}: ` +
    `that collects this same video and does not start or charge another one. ` +
    `Calling without job_id starts and charges a new video.`
  );
}

export function buildVideoFailurePayload(metadata: McpVideoFailureMetadata): Record<string, unknown> {
  const collectableJobId =
    metadata.jobId !== undefined && COLLECTABLE_VIDEO_FAILURE_CATEGORIES.has(metadata.category)
      ? metadata.jobId
      : undefined;
  return {
    error: "Video generation failed",
    failure_stage: metadata.stage,
    error_category: metadata.category,
    ...(metadata.httpStatus === undefined ? {} : { http_status: metadata.httpStatus }),
    ...(metadata.rejectedBy === undefined ? {} : { rejected_by: metadata.rejectedBy }),
    ...(metadata.reason === undefined ? {} : { reason: metadata.reason }),
    provider_job_id_present: metadata.jobIdPresent,
    submit_count: metadata.submitCount,
    poll_count: metadata.pollCount,
    billing_recorded: false,
    ...(collectableJobId === undefined
      ? {}
      : { provider_job_id: collectableJobId, next_step: collectVideoNextStep(collectableJobId, metadata.stage) }),
  };
}

const generateVideoSchema = {
  prompt: z
    .string()
    .describe(
      "Detailed description of the video to generate. Be specific about subject, motion, mood, colors, and composition.",
    ),
  seconds: z.number().optional().describe("Duration in seconds. Clamped to the chosen model's supported values."),
  size: z.enum(["auto", "1920x1080", "1080x1920", "1024x576"]).default("auto").describe("Video resolution"),
  first_frame: z
    .string()
    .optional()
    .describe(
      "Optional workspace-local image path, supported HTTPS image URL, or image data URI to animate as the video's first frame.",
    ),
  model: z.string().optional().describe(describeChatMediaModelParam("video", serverConfig.videoGenModel)),
  output_dir: IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA,
  job_id: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "The `provider_job_id` of an earlier generate_video call that ended without its video. Collects that same video instead of generating a new one: nothing new is started or charged. Pass the same prompt and model as that call.",
    ),
};

/** The only inputs `generate_video` accepts — pinned so skill docs cannot invent parameters. */
export const GENERATE_VIDEO_PARAM_NAMES: readonly string[] = Object.keys(generateVideoSchema);

// Tool: generate_video. Studio's broker owns model, turn, funding, and replay authority.
imagegenServer.tool(
  "generate_video",
  [
    "Generate a short video clip from a text description or a `first_frame` image. The video is saved in the selected workspace media directory and its path is returned.",
    "Keywords: clip, animation, motion, b-roll, text-to-video, image-to-video.",
    "Each call spends the user's credits and can take minutes: generate what the request needs; retrying a failed call is fine, but ask before videos beyond the request.",
    "A failed call that returns `provider_job_id` and `next_step` left the video with the provider: call again with `job_id` set to it to collect that same video instead of paying for a new one.",
    "",
    GENERATE_VIDEO_OUTPUT_DIRECTORY_GUIDANCE,
    ...describeChatMediaModel("video", serverConfig.videoGenModel, "Recognized ids:"),
    ...describeModelChoices(VIDEO_GEN_MODELS),
    "Use `first_frame` to animate an existing workspace image; local paths are validated and converted before submission.",
    "Resolution and duration are automatically clamped to the chosen model's valid range.",
  ].join("\n"),
  generateVideoSchema,
  async ({ prompt, seconds, size, first_frame, model, output_dir, job_id }) => {
    info("imagegen tool start", {
      tool: "generate_video",
      seconds,
      size,
      has_first_frame: first_frame !== undefined,
      model,
      output_dir,
      collect: job_id !== undefined,
    });
    try {
      const storageConfig = await prepareVideoOutputStorage(output_dir);
      // A collect submits nothing, so its first frame is never read or sent.
      const params = await prepareGenerateVideoParams(
        { prompt, seconds, size },
        job_id === undefined ? first_frame : undefined,
      );
      const config = getOpenRouterVideoConfig(model);

      const genResult = await generateVideo(params, config, job_id);

      let storedVideo: StoredVideo;
      try {
        // The file card is NOT registered here. This server is confined to the
        // project tree every chat of the project shares and cannot name the chat
        // it is generating for, so the worker registers the video against the
        // ordering chat's own manifest once the turn's workspace has settled.
        storedVideo = await saveVideoData(genResult.video_data, genResult.source_url, storageConfig);
      } catch {
        const metadata: McpVideoFailureMetadata = {
          stage: "persist_artifact",
          category: "persistence",
          jobIdPresent: true,
          jobId: genResult.job_id,
          submitCount: genResult.submit_count,
          pollCount: genResult.poll_count,
        };
        error("imagegen video persistence failed", {
          tool: "generate_video",
          failure_stage: metadata.stage,
          error_category: metadata.category,
          provider_job_id_present: metadata.jobIdPresent,
          submit_count: metadata.submitCount,
          poll_count: metadata.pollCount,
          billing_recorded: false,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(buildVideoFailurePayload(metadata)) }],
          isError: true,
        };
      }

      if (genResult.cost_usd == null) {
        warn("OpenRouter did not return usage.cost for generate_video", { model: genResult.model });
      }
      const costUsd =
        genResult.cost_usd === undefined ? undefined : costTracker.record(genResult.model, genResult.cost_usd).cost_usd;

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(buildGeneratedVideoPayload(storedVideo, genResult, costUsd), null, 2),
          },
        ],
      };
    } catch (err) {
      if (err instanceof InvalidImageOutputDirectoryError) {
        error("imagegen invalid output directory", {
          tool: "generate_video",
          reason: err.reason,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(invalidImageOutputDirectoryToolPayload(err)) }],
          isError: true,
        };
      }
      if (err instanceof InvalidImageReferenceError) {
        error("imagegen invalid image reference", {
          tool: "generate_video",
          field: err.field,
          reason: err.reason,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ...invalidImageReferenceToolPayload(err),
                ...buildVideoFailurePayload({
                  stage: "resolve_input",
                  category: "invalid_input",
                  jobIdPresent: false,
                  submitCount: 0,
                  pollCount: 0,
                }),
              }),
            },
          ],
          isError: true,
        };
      }
      const metadata: McpVideoFailureMetadata = getVideoGenerationFailureMetadata(err) ?? {
        stage: "connect",
        category: "transport",
        jobIdPresent: false,
        submitCount: 0,
        pollCount: 0,
      };
      error("imagegen tool failed", { tool: "generate_video", model, ...buildVideoFailurePayload(metadata) });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(buildVideoFailurePayload(metadata)),
          },
        ],
        isError: true,
      };
    }
  },
);

// Start the server with stdio transport
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await imagegenServer.connect(transport);
  console.error("MCP ImageGen server started on stdio");
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("Failed to start MCP ImageGen server:", err);
    process.exit(1);
  });
}
