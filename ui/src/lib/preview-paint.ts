import { type Gradient, isGradientValue, parseGradient, serializeGradient } from "./preview-gradient";

export type PaintTarget = "text" | "fill";

export type Paint = { kind: "solid"; color: string } | { kind: "gradient"; gradient: Gradient };

export interface PaintDecl {
  property: string;
  value: string;
}

const TRANSPARENT = "transparent";

function isTextClip(computed: Record<string, string>): boolean {
  return computed.WebkitBackgroundClip === "text" || computed.backgroundClip === "text";
}

/**
 * Reconstruct the current paint of a target from its computed styles so the
 * picker opens on the element's real fill.
 *
 * `fill` reads `background-image` (gradient) else `background-color` (solid).
 * `text` reads the same `background-image` but only counts it as a gradient when
 * the element also has `background-clip: text` (our own text-gradient trick);
 * otherwise the text colour is the solid `color`.
 */
export function paintFromComputed(computed: Record<string, string>, target: PaintTarget): Paint {
  const image = computed.backgroundImage ?? "";
  const gradientActive = isGradientValue(image) && (target === "fill" || isTextClip(computed));
  if (gradientActive) {
    const gradient = parseGradient(image);
    if (gradient) return { kind: "gradient", gradient };
  }
  const solid = target === "fill" ? (computed.backgroundColor ?? "") : (computed.color ?? "");
  return { kind: "solid", color: solid || "#000000" };
}

/**
 * Turn a chosen paint into the set of camelCase style declarations to persist.
 *
 * A gradient can't live in `color`/`background-color`, so a fill gradient writes
 * `background-image` and a text gradient additionally clips the background to the
 * text and makes the fill transparent. Switching back to solid explicitly resets
 * those properties (the store upserts declarations, it can't delete them).
 */
export function paintToDecls(paint: Paint, target: PaintTarget): PaintDecl[] {
  if (target === "fill") {
    if (paint.kind === "gradient") {
      return [{ property: "backgroundImage", value: serializeGradient(paint.gradient) }];
    }
    return [
      { property: "backgroundColor", value: paint.color },
      { property: "backgroundImage", value: "none" },
    ];
  }
  // target === "text"
  if (paint.kind === "gradient") {
    return [
      { property: "backgroundImage", value: serializeGradient(paint.gradient) },
      { property: "WebkitBackgroundClip", value: "text" },
      { property: "backgroundClip", value: "text" },
      { property: "WebkitTextFillColor", value: TRANSPARENT },
      { property: "color", value: TRANSPARENT },
    ];
  }
  return [
    { property: "color", value: paint.color },
    { property: "backgroundImage", value: "none" },
    { property: "WebkitBackgroundClip", value: "border-box" },
    { property: "backgroundClip", value: "border-box" },
    { property: "WebkitTextFillColor", value: "currentcolor" },
  ];
}

/** The CSS value that paints a swatch preview for a paint (solid or gradient). */
export function paintPreviewValue(paint: Paint): string {
  return paint.kind === "gradient" ? serializeGradient(paint.gradient) : paint.color;
}
