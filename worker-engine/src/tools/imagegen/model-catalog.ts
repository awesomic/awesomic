/**
 * Pure OpenRouter media-model catalog.
 *
 * Kept free of MCP/server side effects so the host broker can validate the
 * trusted `model` boundary before swapping in the real upstream key.
 */
export interface MediaModelCatalogEntry {
  readonly id: string;
  readonly blurb: string;
}

export const IMAGE_GEN_MODELS: readonly MediaModelCatalogEntry[] = [
  { id: "google/gemini-3.1-flash-image", blurb: "Nano Banana 2 — fast default" },
  { id: "google/gemini-nano-banana-2.1", blurb: "Nano Banana 2.1 — newest Flash, generation and edits" },
  { id: "google/gemini-3-pro-image", blurb: "Nano Banana Pro — sharper, better text" },
  { id: "google/gemini-3.1-flash-lite-image", blurb: "Nano Banana 2 Lite — fastest/cheapest drafts, bulk" },
  { id: "openai/gpt-image-2.5-sunburst", blurb: "GPT Image 2.5 Sunburst — precise generation and editing" },
  { id: "openai/gpt-image-2.5-flare", blurb: "GPT Image 2.5 Flare — fast everyday generation and editing" },
  { id: "openai/gpt-5-image", blurb: "ChatGPT Images — premium OpenAI visual work" },
  { id: "openai/gpt-5-image-mini", blurb: "cheap drafts" },
  { id: "black-forest-labs/flux-3-image", blurb: "FLUX 3 Image — flagship FLUX, generate only" },
  { id: "black-forest-labs/flux.2-max", blurb: "FLUX.2 Max — photoreal/pro visuals, generate only" },
  { id: "black-forest-labs/flux.2-klein-4b", blurb: "FLUX.2 Klein — fast drafts, generate only" },
  { id: "bytedance-seed/seedream-5-0-flash", blurb: "Seedream 5.0 Flash — fast, low-cost generation and edits" },
  {
    id: "bytedance-seed/seedream-4.5",
    blurb: "Seedream 4.5 — photoreal, multi-image consistency, small text",
  },
];

export const VIDEO_GEN_MODELS: readonly MediaModelCatalogEntry[] = [
  { id: "google/veo-3.1-lite", blurb: "Veo 3.1 Lite — fast default, with audio" },
  { id: "google/veo-3.1-fast", blurb: "Veo 3.1 Fast — sharper Veo, with audio" },
  { id: "bytedance/seedance-2.5", blurb: "Seedance 2.5 — up to 30s at 720p, with audio" },
  { id: "bytedance/seedance-2.0", blurb: "Seedance 2.0 — long takes up to 15s, with audio" },
  { id: "bytedance/seedance-2.0-fast", blurb: "Seedance 2.0 Fast — long takes at 720p, with audio" },
  { id: "kwaivgi/kling-v3.0-pro", blurb: "Kling v3.0 Pro — cinematic, with audio" },
  { id: "alibaba/wan-3.0", blurb: "Wan 3.0 — up to 30s at 1080p from text or a first frame, with audio" },
  { id: "alibaba/wan-2.7", blurb: "Wan 2.7 — first and last frame control, with audio" },
];

export const IMAGE_GEN_MODEL_IDS: readonly string[] = IMAGE_GEN_MODELS.map((entry) => entry.id);
export const VIDEO_GEN_MODEL_IDS: readonly string[] = VIDEO_GEN_MODELS.map((entry) => entry.id);
/** Exact response shape emitted by the real imagegen bundle for that model. */
export const CURSOR_FREE_IMAGE_RESPONSE_MODALITIES = ["image", "text"] as const;

export const IMAGE_MODEL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "google/gemini-nano-banana-2.1": ["nano banana 2.1", "gemini nano banana 2.1"],
  "google/gemini-3.1-flash-image": ["nano banana 2", "gemini 3.1 flash image"],
  "google/gemini-3-pro-image": ["nano banana pro", "gemini 3 pro image"],
  "google/gemini-3.1-flash-lite-image": ["nano banana 2 lite", "gemini 3.1 flash lite image"],
  "openai/gpt-image-2.5-sunburst": ["gpt image 2.5 sunburst", "gpt img 2.5 sunburst"],
  "openai/gpt-image-2.5-flare": ["gpt image 2.5 flare", "gpt img 2.5 flare"],
  "openai/gpt-5-image": ["chatgpt images", "gpt 5 image"],
  "openai/gpt-5-image-mini": ["gpt 5 image mini"],
  "black-forest-labs/flux-3-image": ["flux 3 image", "flux 3"],
  "black-forest-labs/flux.2-max": ["flux 2 max", "flux max"],
  "black-forest-labs/flux.2-klein-4b": ["flux 2 klein 4b", "flux 2 klein", "flux klein"],
  "bytedance-seed/seedream-5-0-flash": ["seedream 5.0 flash", "seedream 5 flash"],
  "bytedance-seed/seedream-4.5": ["seedream 4.5", "seedream"],
};

// Ambiguous family references still express image intent but not one exact model.
export const IMAGE_MODEL_FAMILY_ALIASES = [
  { reference: "google", establishesImageIntent: false },
  { reference: "gemini", establishesImageIntent: false },
  { reference: "nano banana", establishesImageIntent: true },
  { reference: "openai", establishesImageIntent: false },
  { reference: "gpt image", establishesImageIntent: true },
  { reference: "gpt img", establishesImageIntent: true },
  { reference: "black forest labs", establishesImageIntent: false },
  { reference: "flux", establishesImageIntent: false },
  { reference: "bytedance seed", establishesImageIntent: true },
] as const;

export interface ImageModelDirective {
  readonly modelId: string | null;
  /** True when the reference itself is specific enough to request image work. */
  readonly establishesImageIntent: boolean;
}

export interface ImageModelReferenceMatch extends ImageModelDirective {
  readonly start: number;
  readonly end: number;
  readonly exact: boolean;
}

export interface ImageModelDirectiveScan {
  readonly normalized: string;
  readonly matches: readonly ImageModelReferenceMatch[];
  readonly exceededBudget: boolean;
}

/** Bound adversarial prose parsing well below the one-million-character message boundary. */
export const IMAGE_MODEL_DIRECTIVE_MAX_INPUT_CHARS = 100_000;
export const IMAGE_MODEL_DIRECTIVE_MAX_MATCHES = 4_096;

function normalizeImageModelReference(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[/_-]+/g, " ")
    .replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function* delimitedReferenceRanges(input: string, reference: string): Generator<{ start: number; end: number }> {
  let offset = 0;
  while (offset <= input.length - reference.length) {
    const start = input.indexOf(reference, offset);
    if (start < 0) break;
    const end = start + reference.length;
    const leftCodePointStart =
      start > 1 && /[\uDC00-\uDFFF]/.test(input[start - 1] ?? "") && /[\uD800-\uDBFF]/.test(input[start - 2] ?? "")
        ? start - 2
        : start - 1;
    const leftCharacter = start === 0 ? "" : input.slice(leftCodePointStart, start);
    const rightCodePoint = input.codePointAt(end);
    const rightCharacter = rightCodePoint === undefined ? "" : String.fromCodePoint(rightCodePoint);
    const leftDelimited = start === 0 || !/[\p{L}\p{N}]/u.test(leftCharacter);
    const rightDelimited = end === input.length || !/[\p{L}\p{N}]/u.test(rightCharacter);
    if (leftDelimited && rightDelimited) yield { start, end };
    offset = start + 1;
  }
}

const IMAGE_MODEL_REFERENCES = IMAGE_GEN_MODELS.flatMap((entry) =>
  [entry.id, ...(IMAGE_MODEL_ALIASES[entry.id] ?? [])].map((reference) => ({
    id: entry.id,
    reference: normalizeImageModelReference(reference),
  })),
).sort((left, right) => right.reference.length - left.reference.length);

const IMAGE_MODEL_FAMILY_REFERENCES = [...IMAGE_MODEL_FAMILY_ALIASES].sort(
  (left, right) => right.reference.length - left.reference.length,
);

function isRangeCoveredByOneMatch(coverage: Int32Array, start: number, end: number): boolean {
  const owner = coverage[start];
  return owner !== 0 && coverage[end - 1] === owner;
}

function retainRange(coverage: Int32Array, matchNumber: number, start: number, end: number): void {
  coverage.fill(matchNumber, start, end);
}

/**
 * Scan every model-reference occurrence and retain normalized character spans.
 * Consumers that interpret prose context must do so per occurrence; the simpler
 * directive helpers below intentionally preserve their historical deduplication.
 */
export function scanImageModelDirectives(value: string): ImageModelDirectiveScan {
  if (value.length > IMAGE_MODEL_DIRECTIVE_MAX_INPUT_CHARS) {
    return { normalized: "", matches: [], exceededBudget: true };
  }
  const normalized = normalizeImageModelReference(value);
  const coverage = new Int32Array(normalized.length);
  const exactMatches: ImageModelReferenceMatch[] = [];
  for (const model of IMAGE_MODEL_REFERENCES) {
    for (const range of delimitedReferenceRanges(normalized, model.reference)) {
      if (isRangeCoveredByOneMatch(coverage, range.start, range.end)) continue;
      exactMatches.push({ modelId: model.id, establishesImageIntent: true, exact: true, ...range });
      if (exactMatches.length > IMAGE_MODEL_DIRECTIVE_MAX_MATCHES) {
        return { normalized: "", matches: [], exceededBudget: true };
      }
      retainRange(coverage, exactMatches.length, range.start, range.end);
    }
  }

  const familyMatches: ImageModelReferenceMatch[] = [];
  for (const family of IMAGE_MODEL_FAMILY_REFERENCES) {
    for (const range of delimitedReferenceRanges(normalized, family.reference)) {
      if (isRangeCoveredByOneMatch(coverage, range.start, range.end)) continue;
      familyMatches.push({
        modelId: null,
        establishesImageIntent: family.establishesImageIntent,
        exact: false,
        ...range,
      });
      if (exactMatches.length + familyMatches.length > IMAGE_MODEL_DIRECTIVE_MAX_MATCHES) {
        return { normalized: "", matches: [], exceededBudget: true };
      }
      retainRange(coverage, exactMatches.length + familyMatches.length, range.start, range.end);
    }
  }

  return {
    normalized,
    exceededBudget: false,
    matches: [...exactMatches, ...familyMatches].sort(
      (left, right) => left.start - right.start || right.end - right.start - (left.end - left.start),
    ),
  };
}

/** Resolve a canonical catalog id from a structured selection or explicit prose alias. */
export function resolveImageModelReference(value: string): string | null {
  return resolveImageModelDirective(value)?.modelId ?? null;
}

/** Classify a supported image-model reference without guessing from ordinary provider prose. */
export function resolveImageModelDirective(value: string): ImageModelDirective | null {
  return resolveImageModelDirectives(value)[0] ?? null;
}

/** Classify every independent image-model constraint; result does not depend on prose order. */
export function resolveImageModelDirectives(value: string): readonly ImageModelDirective[] {
  const seen = new Set<string>();
  return scanImageModelDirectives(value)
    .matches.filter((match) => {
      const key = match.modelId ?? `family:${match.start}:${match.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ modelId, establishesImageIntent }) => ({ modelId, establishesImageIntent }));
}

/** Whether prose explicitly names a supported image model or model family. */
export function hasImageModelReference(value: string): boolean {
  return resolveImageModelDirectives(value).length > 0;
}

/** Include the operator-selected image default without opening the video endpoint to it. */
export function configuredOpenRouterImageModelIds(env: Record<string, string | undefined>): readonly string[] {
  const ids = new Set(IMAGE_GEN_MODEL_IDS);
  const configured = env.IMAGE_GEN_MODEL?.trim();
  if (configured) ids.add(configured);
  return [...ids];
}

/** Include the operator-selected video default without opening the image endpoint to it. */
export function configuredOpenRouterVideoModelIds(env: Record<string, string | undefined>): readonly string[] {
  const ids = new Set(VIDEO_GEN_MODEL_IDS);
  const configured = env.VIDEO_GEN_MODEL?.trim();
  if (configured) ids.add(configured);
  return [...ids];
}
