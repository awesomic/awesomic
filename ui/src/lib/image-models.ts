import type { ModelHint } from "@/lib/model-hints";

export type ImageModelProvider = "google" | "openai" | "black-forest-labs" | "bytedance-seed";

export type ImageModelId =
  | "google/gemini-3.1-flash-image"
  | "google/gemini-nano-banana-2.1"
  | "google/gemini-3-pro-image"
  | "google/gemini-3.1-flash-lite-image"
  | "openai/gpt-image-2.5-sunburst"
  | "openai/gpt-image-2.5-flare"
  | "openai/gpt-5-image"
  | "openai/gpt-5-image-mini"
  | "black-forest-labs/flux-3-image"
  | "black-forest-labs/flux.2-max"
  | "black-forest-labs/flux.2-klein-4b"
  | "bytedance-seed/seedream-5-0-flash"
  | "bytedance-seed/seedream-4.5";

export interface ImageModelDef {
  id: ImageModelId;
  name: string;
  providerLabel: string;
  provider: ImageModelProvider;
  description: string;
  supportsEdit: boolean;
  /** Plain-language guidance shown as tags on the agent-settings model list. */
  hint: ModelHint;
}

export const IMAGE_MODELS: readonly ImageModelDef[] = [
  {
    id: "google/gemini-3.1-flash-image",
    name: "Nano Banana 2",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Fast default for generation and natural-language edits.",
    supportsEdit: true,
    hint: { archetype: "balanced", cost: "low", bestFor: "fast quality drafts and edits" },
  },
  {
    id: "google/gemini-nano-banana-2.1",
    name: "Nano Banana 2.1",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Newest Flash image model for generation and natural-language edits.",
    supportsEdit: true,
    hint: { archetype: "balanced", cost: "low", bestFor: "newest Flash drafts and edits" },
  },
  {
    id: "google/gemini-3-pro-image",
    name: "Nano Banana Pro",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Higher-fidelity compositions and stronger text rendering.",
    supportsEdit: true,
    hint: { archetype: "top-tier", cost: "high", bestFor: "complex scenes, sharp text" },
  },
  {
    id: "google/gemini-3.1-flash-lite-image",
    name: "Nano Banana 2 Lite",
    providerLabel: "Google DeepMind",
    provider: "google",
    description: "Fastest and cheapest Gemini option for bulk drafts and quick edits.",
    supportsEdit: true,
    hint: { archetype: "fast-cheap", cost: "low", bestFor: "bulk drafts and quick edits" },
  },
  {
    id: "openai/gpt-image-2.5-sunburst",
    name: "GPT Image 2.5 Sunburst",
    providerLabel: "OpenAI",
    provider: "openai",
    description: "Precise image generation and detailed edits.",
    supportsEdit: true,
    hint: { archetype: "top-tier", cost: "high", bestFor: "precise edits and detailed visual work" },
  },
  {
    id: "openai/gpt-image-2.5-flare",
    name: "GPT Image 2.5 Flare",
    providerLabel: "OpenAI",
    provider: "openai",
    description: "Fast, high-quality everyday image generation and edits.",
    supportsEdit: true,
    hint: { archetype: "balanced", cost: "high", bestFor: "fast everyday images and edits" },
  },
  {
    id: "openai/gpt-5-image",
    name: "ChatGPT Images",
    providerLabel: "OpenAI",
    provider: "openai",
    description: "Premium OpenAI image model for detailed ChatGPT-style visual work.",
    supportsEdit: true,
    hint: { archetype: "top-tier", cost: "high", bestFor: "photoreal with accurate text" },
  },
  {
    id: "openai/gpt-5-image-mini",
    name: "GPT-5 Image Mini",
    providerLabel: "OpenAI",
    provider: "openai",
    description: "Lower-cost OpenAI image option for quick drafts and variants.",
    supportsEdit: true,
    hint: { archetype: "fast-cheap", cost: "low", bestFor: "cheap, fast drafts" },
  },
  {
    id: "black-forest-labs/flux-3-image",
    name: "FLUX 3 Image",
    providerLabel: "Black Forest Labs",
    provider: "black-forest-labs",
    description: "Flagship FLUX model for photoreal and production visuals.",
    supportsEdit: false,
    hint: { archetype: "top-tier", cost: "mid", bestFor: "photoreal hero shots" },
  },
  {
    id: "black-forest-labs/flux.2-max",
    name: "FLUX.2 Max",
    providerLabel: "Black Forest Labs",
    provider: "black-forest-labs",
    description: "Highest-quality FLUX option for photoreal and production visuals.",
    supportsEdit: false,
    hint: { archetype: "top-tier", cost: "high", bestFor: "photoreal hero shots" },
  },
  {
    id: "black-forest-labs/flux.2-klein-4b",
    name: "FLUX.2 Klein",
    providerLabel: "Black Forest Labs",
    provider: "black-forest-labs",
    description: "Fast lightweight FLUX option for inexpensive drafts and variant exploration.",
    supportsEdit: false,
    hint: { archetype: "fast-cheap", cost: "low", bestFor: "fast, cheap drafts" },
  },
  {
    id: "bytedance-seed/seedream-5-0-flash",
    name: "Seedream 5.0 Flash",
    providerLabel: "ByteDance",
    provider: "bytedance-seed",
    description: "Fast, low-cost Seedream model for high-volume generation and edits.",
    supportsEdit: true,
    hint: { archetype: "fast-cheap", cost: "low", bestFor: "high-volume photoreal drafts" },
  },
  {
    id: "bytedance-seed/seedream-4.5",
    name: "Seedream 4.5",
    providerLabel: "ByteDance",
    provider: "bytedance-seed",
    description: "Photoreal ByteDance model with multi-image consistency and legible small text.",
    supportsEdit: true,
    hint: { archetype: "value", cost: "mid", bestFor: "photoreal, consistent multi-image sets" },
  },
] as const;

export const DEFAULT_IMAGE_MODEL_ID: ImageModelId = "google/gemini-3.1-flash-image";
export const IMAGE_MODEL_IDS = IMAGE_MODELS.map((model) => model.id) as [ImageModelId, ...ImageModelId[]];

// Google shut the `-preview` Gemini image aliases down on 2026-06-25; the GA slugs
// are the same models at the same price, so a stored preview preference maps across
// instead of resetting the user to the default.
const LEGACY_IMAGE_MODEL_REPLACEMENTS: Readonly<Record<string, ImageModelId>> = {
  "openai/gpt-5.4-image-2": "openai/gpt-5-image",
  "black-forest-labs/flux.2-pro": "black-forest-labs/flux.2-max",
  "google/gemini-2.5-flash-image": "google/gemini-3.1-flash-image",
  "google/gemini-3.1-flash-image-preview": "google/gemini-3.1-flash-image",
  "google/gemini-3-pro-image-preview": "google/gemini-3-pro-image",
};

export type ImageModelOption = ImageModelDef & {
  label: string;
  lab: string;
  brand: ImageModelProvider;
};

export const IMAGE_MODEL_OPTIONS = IMAGE_MODELS.map((model) => ({
  ...model,
  label: model.name,
  lab: model.providerLabel,
  brand: model.provider,
})) as readonly ImageModelOption[];

export function getImageModel(id: ImageModelId): ImageModelDef {
  const fallback = IMAGE_MODELS[0];
  if (!fallback) throw new Error("No image models configured");
  return IMAGE_MODELS.find((m) => m.id === id) ?? fallback;
}

export function isImageModelId(value: unknown): value is ImageModelId {
  return typeof value === "string" && IMAGE_MODEL_IDS.includes(value as ImageModelId);
}

export function normalizeImageModelId(value: unknown): ImageModelId {
  if (isImageModelId(value)) return value;
  if (typeof value === "string" && value in LEGACY_IMAGE_MODEL_REPLACEMENTS) {
    return LEGACY_IMAGE_MODEL_REPLACEMENTS[value] ?? DEFAULT_IMAGE_MODEL_ID;
  }
  return DEFAULT_IMAGE_MODEL_ID;
}
