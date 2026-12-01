export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  lime: "#00ff00",
  green: "#008000",
  blue: "#0000ff",
  yellow: "#ffff00",
  cyan: "#00ffff",
  magenta: "#ff00ff",
  gray: "#808080",
  grey: "#808080",
  silver: "#c0c0c0",
  transparent: "#00000000",
};

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampAlpha(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function toHex(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0");
}

function expandShortHex(hex: string): string {
  const r = hex[1];
  const g = hex[2];
  const b = hex[3];
  const a = hex[4];
  return `#${r}${r}${g}${g}${b}${b}${a ? `${a}${a}` : ""}`;
}

/** Parse any supported CSS color (hex 3/4/6/8, rgb/rgba, common names) to Rgba. */
export function parseCssColor(value?: string): Rgba {
  const fallback: Rgba = { r: 0, g: 0, b: 0, a: 1 };
  if (!value) return fallback;
  let trimmed = value.trim().toLowerCase();

  if (NAMED_COLORS[trimmed]) trimmed = NAMED_COLORS[trimmed] as string;
  if (/^#[0-9a-f]{3,4}$/i.test(trimmed)) trimmed = expandShortHex(trimmed);

  const hex = trimmed.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i);
  if (hex) {
    return {
      r: Number.parseInt(hex[1] as string, 16),
      g: Number.parseInt(hex[2] as string, 16),
      b: Number.parseInt(hex[3] as string, 16),
      a: hex[4] ? Number.parseInt(hex[4], 16) / 255 : 1,
    };
  }

  const rgb = trimmed.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)$/i);
  if (rgb) {
    return {
      r: clampByte(Number(rgb[1])),
      g: clampByte(Number(rgb[2])),
      b: clampByte(Number(rgb[3])),
      a: rgb[4] ? clampAlpha(Number(rgb[4])) : 1,
    };
  }

  return fallback;
}

/** `#rrggbb`, ignoring alpha. */
export function rgbaToHex6(c: Rgba): string {
  return `#${toHex(c.r)}${toHex(c.g)}${toHex(c.b)}`;
}

/** Serialize back to CSS: opaque → `#rrggbb`, translucent → `rgba(r, g, b, a)`. */
export function formatCssColor(c: Rgba): string {
  if (c.a >= 1) return rgbaToHex6(c);
  const a = Math.round(clampAlpha(c.a) * 100) / 100;
  return `rgba(${clampByte(c.r)}, ${clampByte(c.g)}, ${clampByte(c.b)}, ${a})`;
}

/**
 * Normalize an arbitrary CSS color to a `#rrggbb` string (alpha dropped).
 * Unknown values fall back to black so the picker always opens on something.
 */
export function cssColorToHex(value: string | undefined): string {
  return rgbaToHex6(parseCssColor(value));
}
