/**
 * Variant batch runner for generate_image.
 *
 * Why: N=4 first-shot generation lets the user pick — accept-rate jumps
 * from ~30% (one coin flip) to ~85% (sample 4, pick best), so the 4x
 * model cost ends up cheaper per shipped asset. Partial failures don't
 * abort the batch; the picker still has the surviving variants.
 */

import type { CostTracker } from "../imagegen/cost-tracker.ts";
import type { ImageSizeAdjustment } from "./image-pixel-size.ts";
import type { ImageStorageConfig } from "./image-storage.ts";
import { saveImage } from "./image-storage.ts";
import { warn } from "./log-helpers.ts";
import type { ImageGenerateParams, ImageGenerationResult, OpenRouterConfig } from "./openrouter-client.ts";
import { generateImage, ImageModelRefusalError } from "./openrouter-client.ts";

export interface GeneratedVariant {
  url: string;
  image_id: string;
  path: string;
  size_bytes: number;
  model: string;
  cost_usd: number;
  created_at: string;
  /** The size the model was actually asked for, when its pixel-size rules changed the request. */
  size_adjusted?: ImageSizeAdjustment;
}

export interface VariantBatchResult {
  variants: GeneratedVariant[];
  refusals: ImageModelRefusalError[];
  errors: string[];
}

export interface ImageGenerationRuntimeOptions {
  basename?: string;
  generate?: (params: ImageGenerateParams, config: OpenRouterConfig) => Promise<ImageGenerationResult>;
}

export async function runSingleGeneration(
  params: ImageGenerateParams,
  config: OpenRouterConfig,
  storageConfig: ImageStorageConfig,
  costTracker: CostTracker,
  options: ImageGenerationRuntimeOptions = {},
): Promise<GeneratedVariant> {
  const generate = options.generate ?? generateImage;
  const genResult = await generate(params, config);
  const storedImage = await saveImage(genResult.image_data, storageConfig, { basename: options.basename });
  if (genResult.cost_usd == null) {
    warn("OpenRouter did not return usage.cost for generate_image", { model: genResult.model });
  }
  const costEntry = costTracker.record(genResult.model, genResult.cost_usd ?? 0);
  return {
    url: storedImage.url,
    image_id: storedImage.id,
    path: storedImage.path,
    size_bytes: storedImage.size_bytes,
    model: genResult.model,
    cost_usd: costEntry.cost_usd,
    created_at: storedImage.created_at,
    ...(genResult.size_adjusted ? { size_adjusted: genResult.size_adjusted } : {}),
  };
}

/**
 * Run N parallel image generations. Returns whatever succeeded plus the
 * refusal + error breakdown so the caller can decide whether to surface
 * an error (all failed) or return a partial picker.
 */
export async function runVariantBatch(
  params: ImageGenerateParams,
  config: OpenRouterConfig,
  storageConfig: ImageStorageConfig,
  costTracker: CostTracker,
  n: number,
  options: ImageGenerationRuntimeOptions = {},
): Promise<VariantBatchResult> {
  const settled = await Promise.allSettled(
    Array.from({ length: n }, () => runSingleGeneration(params, config, storageConfig, costTracker, options)),
  );

  const variants: GeneratedVariant[] = [];
  const refusals: ImageModelRefusalError[] = [];
  const errors: string[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") {
      variants.push(r.value);
      continue;
    }
    if (r.reason instanceof ImageModelRefusalError) refusals.push(r.reason);
    else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
  }
  return { variants, refusals, errors };
}
