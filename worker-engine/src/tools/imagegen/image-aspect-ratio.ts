import type { AspectRatio } from "@/shared/index.ts";
import type { ImageModelRequestSpec } from "./openrouter-client.ts";

/**
 * Studio offers one aspect-ratio vocabulary to every image model, while each
 * model whose request carries `aspect_ratio` as a field accepts its own subset
 * and answers anything else with a 400 (GPT Image 2.5 refuses `4:5`, FLUX
 * refuses `1.91:1`). This resolves the value that goes on the wire before the
 * request is sent, so an unsupported ratio never reaches a paid call.
 */

/**
 * The one substitution Studio has always made: `1.91:1` (the link-ad ratio) is
 * sent as the nearest common ratio `16:9` when a model does not take it.
 */
const ASPECT_RATIO_SUBSTITUTES: Readonly<Partial<Record<AspectRatio, AspectRatio>>> = { "1.91:1": "16:9" };

/** The requested ratio is not one the model accepts and has no declared substitute. */
class UnsupportedImageAspectRatioError extends Error {
  // Read by the chat agent and, through Video Studio image jobs, by a person,
  // so it states only the facts; agent coaching lives in the tool description.
  constructor(model: string, requested: AspectRatio, accepted: readonly AspectRatio[]) {
    super(`${model} does not accept aspect ratio ${requested}. Supported aspect ratios: ${accepted.join(", ")}.`);
    this.name = "UnsupportedImageAspectRatioError";
  }
}

/**
 * The `aspect_ratio` value to send for `model`: the requested one when the
 * model's spec accepts it, else its declared substitute, else a refusal that
 * lists what the model accepts. A spec without `aspectRatios` carries the ratio
 * only as prompt text, so any value passes.
 */
export function resolveWireAspectRatio(
  model: string,
  spec: Pick<ImageModelRequestSpec, "aspectRatios">,
  requested: AspectRatio,
): AspectRatio {
  const accepted = spec.aspectRatios;
  if (!accepted || accepted.includes(requested)) return requested;
  const substitute = ASPECT_RATIO_SUBSTITUTES[requested];
  if (substitute && accepted.includes(substitute)) return substitute;
  throw new UnsupportedImageAspectRatioError(model, requested, accepted);
}
