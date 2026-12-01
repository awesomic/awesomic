/**
 * Fit an agent-requested `WIDTHxHEIGHT` image size to a model's declared
 * pixel-size rules before it reaches the provider.
 *
 * Why: the agent picks sizes from placement specs (1920x1080 hero, 1080x1350
 * IG portrait) while GPT Image 2.5 rejects any side not divisible by 16 and
 * any size over its pixel budget with a 400 — the whole call fails over a few
 * pixels. Sending the nearest size the model accepts, and telling the agent
 * which size was used, turns that failure into the image the agent wanted.
 */

export interface ImagePixelSizeRules {
  /** Both width and height must be a multiple of this. */
  readonly multipleOf: number;
  /** Longest allowed side, in pixels. */
  readonly maxEdge: number;
  /** Largest allowed long-side / short-side ratio. */
  readonly maxAspectRatio: number;
  readonly minPixels: number;
  readonly maxPixels: number;
}

/** Reported to the agent in the tool result when the sent size differs from the requested one. */
export interface ImageSizeAdjustment {
  readonly requested: string;
  readonly used: string;
  readonly reason: string;
}

const PIXEL_SIZE = /^(\d+)x(\d+)$/i;

/** An exact `WIDTHxHEIGHT` size, which fixes the image's shape by itself; a tier such as "2K" or "auto" does not. */
export function isPixelImageSize(size: string): boolean {
  return PIXEL_SIZE.test(size);
}

function fits(width: number, height: number, rules: ImagePixelSizeRules): boolean {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const pixels = width * height;
  return (
    width % rules.multipleOf === 0 &&
    height % rules.multipleOf === 0 &&
    long <= rules.maxEdge &&
    long <= short * rules.maxAspectRatio &&
    pixels >= rules.minPixels &&
    pixels <= rules.maxPixels
  );
}

/** Positive multiples of `step` around `value`: one below its floor through one above its ceiling. */
function snapCandidates(value: number, step: number): number[] {
  const floor = Math.floor(value / step);
  return [floor - 1, floor, floor + 1, floor + 2].filter((k) => k > 0).map((k) => k * step);
}

/**
 * Return `requested` unchanged when it already satisfies `rules` or is not a
 * plain `WIDTHxHEIGHT` pixel size (OpenRouter also accepts tiers such as "2K"
 * and "auto"; the provider remains the judge of those). Otherwise return the
 * nearest valid size: clamp the aspect ratio, scale into the edge and pixel
 * budget, then snap each side to the step with the smallest change.
 */
export function fitImagePixelSize(requested: string, rules: ImagePixelSizeRules): string {
  const match = PIXEL_SIZE.exec(requested);
  if (!match) return requested;
  const requestedWidth = Number(match[1]);
  const requestedHeight = Number(match[2]);
  if (requestedWidth < 1 || requestedHeight < 1) return requested;
  if (fits(requestedWidth, requestedHeight, rules)) return requested;

  let width = requestedWidth;
  let height = requestedHeight;
  if (width > height * rules.maxAspectRatio) width = height * rules.maxAspectRatio;
  else if (height > width * rules.maxAspectRatio) height = width * rules.maxAspectRatio;

  const pixels = width * height;
  const scale =
    pixels < rules.minPixels
      ? Math.sqrt(rules.minPixels / pixels)
      : Math.min(1, rules.maxEdge / Math.max(width, height), Math.sqrt(rules.maxPixels / pixels));
  const targetWidth = width * scale;
  const targetHeight = height * scale;
  const targetRatio = Math.log(targetWidth / targetHeight);

  // Smallest per-side change first, so 1920x1080 becomes 1920x1088 rather than
  // a size that also moves the side the agent got right; then the closer shape;
  // then the larger size, which the agent can crop to an exact placement.
  let best: { width: number; height: number; sideError: number; ratioError: number } | null = null;
  const EPSILON = 1e-9;
  for (const w of snapCandidates(targetWidth, rules.multipleOf)) {
    for (const h of snapCandidates(targetHeight, rules.multipleOf)) {
      if (!fits(w, h, rules)) continue;
      const sideError = Math.abs(w - targetWidth) + Math.abs(h - targetHeight);
      const ratioError = Math.abs(Math.log(w / h) - targetRatio);
      const better =
        !best ||
        sideError < best.sideError - EPSILON ||
        (Math.abs(sideError - best.sideError) <= EPSILON &&
          (ratioError < best.ratioError - EPSILON ||
            (Math.abs(ratioError - best.ratioError) <= EPSILON && w * h > best.width * best.height)));
      if (better) best = { width: w, height: h, sideError, ratioError };
    }
  }
  if (!best) {
    throw new Error(`Image size ${requested} cannot be fitted to: ${describeImagePixelSizeRules(rules)}`);
  }
  return `${best.width}x${best.height}`;
}

/** Plain-language rules, derived from the rules object so the agent-facing reason cannot drift. */
export function describeImagePixelSizeRules(rules: ImagePixelSizeRules): string {
  return [
    `width and height divisible by ${rules.multipleOf}`,
    `each side at most ${rules.maxEdge} px`,
    `aspect ratio within ${rules.maxAspectRatio}:1`,
    `${rules.minPixels}–${rules.maxPixels} total pixels`,
  ].join(", ");
}

/** Fit an optional requested size; `adjusted` is set only when the sent size differs. */
export function fitRequestedImageSize(
  requested: string | undefined,
  rules: ImagePixelSizeRules | undefined,
): { size: string | undefined; adjusted?: ImageSizeAdjustment } {
  if (!requested || !rules) return { size: requested };
  const used = fitImagePixelSize(requested, rules);
  if (used === requested) return { size: requested };
  return { size: used, adjusted: { requested, used, reason: describeImagePixelSizeRules(rules) } };
}
