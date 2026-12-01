export type GradientType = "linear" | "radial";

export interface GradientStop {
  color: string;
  position: number;
}

export interface Gradient {
  type: GradientType;
  angle: number;
  stops: GradientStop[];
}

export const DEFAULT_GRADIENT: Gradient = {
  type: "linear",
  angle: 90,
  stops: [
    { color: "#000000", position: 0 },
    { color: "#ffffff", position: 100 },
  ],
};

const DIRECTION_ANGLES: Record<string, number> = {
  "to top": 0,
  "to right": 90,
  "to bottom": 180,
  "to left": 270,
  "to top right": 45,
  "to right top": 45,
  "to bottom right": 135,
  "to right bottom": 135,
  "to bottom left": 225,
  "to left bottom": 225,
  "to top left": 315,
  "to left top": 315,
};

export function isGradientValue(value: string): boolean {
  return /(^|\s)(linear|radial|conic)-gradient\s*\(/i.test(value);
}

function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of input) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

function parseStop(segment: string): GradientStop | null {
  const trimmed = segment.trim();
  if (trimmed === "") return null;
  const match = trimmed.match(/^(.*?)\s+(-?\d+(?:\.\d+)?)%$/);
  if (match) {
    const color = (match[1] as string).trim();
    const position = Number.parseFloat(match[2] as string);
    if (color === "") return null;
    return { color, position };
  }
  return { color: trimmed, position: Number.NaN };
}

function normalizeStops(raw: GradientStop[]): GradientStop[] {
  const n = raw.length;
  return raw.map((s, i) => {
    if (Number.isFinite(s.position)) return s;
    const position = n <= 1 ? 0 : Math.round((i / (n - 1)) * 100);
    return { color: s.color, position };
  });
}

/**
 * Parse a CSS `linear-gradient(...)` / `radial-gradient(...)` value into a
 * structured `Gradient`. Returns null for anything that isn't a supported
 * gradient (e.g. `none`, a solid color, a conic gradient). Colors keep their
 * original form (hex / rgb / rgba / named) so a round-trip is lossless.
 */
export function parseGradient(value: string): Gradient | null {
  const trimmed = value.trim();
  const linear = trimmed.match(/^linear-gradient\s*\((.*)\)$/is);
  const radial = trimmed.match(/^radial-gradient\s*\((.*)\)$/is);
  if (!linear && !radial) return null;

  const type: GradientType = linear ? "linear" : "radial";
  const inner = (linear ?? radial)?.[1] ?? "";
  const segments = splitTopLevel(inner);
  if (segments.length === 0) return null;

  let angle = type === "linear" ? 90 : 0;
  let stopSegments = segments;

  const first = segments[0] as string;
  const isStop =
    /(^#|^rgb|^hsl|\d+%$|^[a-z]+$)/i.test(first) && !/gradient|circle|ellipse|closest|farthest|at\s/i.test(first);
  const angleMatch = first.match(/^(-?\d+(?:\.\d+)?)deg$/i);
  const dirKey = first.toLowerCase();

  if (type === "linear") {
    if (angleMatch) {
      angle = Number.parseFloat(angleMatch[1] as string);
      stopSegments = segments.slice(1);
    } else if (dirKey in DIRECTION_ANGLES) {
      angle = DIRECTION_ANGLES[dirKey] as number;
      stopSegments = segments.slice(1);
    }
  } else if (!isStop) {
    // radial: drop the leading shape/position segment (e.g. "circle at center").
    stopSegments = segments.slice(1);
  }

  const stops = normalizeStops(stopSegments.map(parseStop).filter((s): s is GradientStop => s !== null));
  if (stops.length < 2) return null;
  return { type, angle, stops };
}

/** Serialize a `Gradient` back to a CSS value (stops sorted by position). */
export function serializeGradient(gradient: Gradient): string {
  const stops = [...gradient.stops]
    .sort((a, b) => a.position - b.position)
    .map((s) => `${s.color} ${s.position}%`)
    .join(", ");
  if (gradient.type === "radial") return `radial-gradient(circle, ${stops})`;
  return `linear-gradient(${gradient.angle}deg, ${stops})`;
}
