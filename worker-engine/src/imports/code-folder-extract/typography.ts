/**
 * Typography extractor — sweeps CSS + JS/TS for font-family, font-size,
 * font-weight declarations, plus Tailwind text-{size} and font-{weight}
 * utility classes. Output is normalised:
 *   - Sizes converted to px (1rem = 16px assumption — flagged as a warning
 *     in `layout-hints.ts` if `html { font-size: ... }` overrides this).
 *   - Weights mapped: `bold` → 700, `normal` → 400, etc.
 *
 * v1 deliberate scope: literal CSS + Tailwind v3 default scales. Custom
 * font-size scales / styled-component theme objects are picked up by the
 * regex fall-through where they look like CSS values.
 */

import type { TypographyTokens } from "@/shared/types/code-folder-design-tokens.ts";
import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

const FONT_FAMILY_RE = /(?:font-family|fontFamily)\s*[:=]\s*['"]?([^;'"\n}]+)['"]?/g;
const FONT_SIZE_RE = /(?:font-size|fontSize)\s*[:=]\s*['"]?([\d.]+)(rem|em|px)['"]?/g;
const FONT_WEIGHT_RE =
  /(?:font-weight|fontWeight)\s*[:=]\s*['"]?(\d{2,3}|bold|normal|light|medium|semibold|black|bolder|lighter)['"]?/gi;

/** Tailwind v3 text-{size} scale (default values, in px). */
const TW_TEXT_SCALE: Record<string, number> = {
  "text-xs": 12,
  "text-sm": 14,
  "text-base": 16,
  "text-lg": 18,
  "text-xl": 20,
  "text-2xl": 24,
  "text-3xl": 30,
  "text-4xl": 36,
  "text-5xl": 48,
  "text-6xl": 60,
  "text-7xl": 72,
  "text-8xl": 96,
  "text-9xl": 128,
};

/** Tailwind v3 font-{weight} scale → numeric weight. */
const TW_WEIGHT_SCALE: Record<string, number> = {
  "font-thin": 100,
  "font-extralight": 200,
  "font-light": 300,
  "font-normal": 400,
  "font-medium": 500,
  "font-semibold": 600,
  "font-bold": 700,
  "font-extrabold": 800,
  "font-black": 900,
};

const TYPO_FILE_EXTS = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".tsx",
  ".jsx",
  ".ts",
  ".js",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
]);

const CLASS_FILE_EXTS = new Set([".tsx", ".jsx", ".html", ".htm", ".vue", ".svelte"]);

const NAMED_WEIGHT: Record<string, number> = {
  thin: 100,
  extralight: 200,
  light: 300,
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
  extrabold: 800,
  black: 900,
  bolder: 700,
  lighter: 300,
};

export function extractTypography(files: ScannedFile[]): TypographyTokens {
  const familyUsage = new Map<string, number>();
  const sizes = new Set<number>();
  const weights = new Set<number>();

  for (const file of files) {
    if (file.body === null) continue;
    if (!hasTypoExtension(file.path)) continue;

    let matches = 0;

    for (const m of file.body.matchAll(FONT_FAMILY_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const fam = normaliseFamily(m[1] ?? "");
      if (!fam) continue;
      familyUsage.set(fam, (familyUsage.get(fam) ?? 0) + 1);
      matches += 1;
    }

    for (const m of file.body.matchAll(FONT_SIZE_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const value = Number(m[1]);
      const unit = (m[2] ?? "").toLowerCase();
      if (!Number.isFinite(value) || value <= 0) continue;
      const px = unit === "rem" || unit === "em" ? Math.round(value * 16) : Math.round(value);
      if (px > 0 && px <= 200) sizes.add(px);
      matches += 1;
    }

    for (const m of file.body.matchAll(FONT_WEIGHT_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const raw = (m[1] ?? "").toLowerCase();
      const numeric = /^\d+$/.test(raw) ? Number(raw) : NAMED_WEIGHT[raw];
      if (numeric && numeric >= 100 && numeric <= 900) weights.add(numeric);
      matches += 1;
    }

    if (matches < MAX_MATCHES_PER_FILE && hasClassExtension(file.path)) {
      for (const cls of Object.keys(TW_TEXT_SCALE)) {
        if (file.body.includes(cls)) sizes.add(TW_TEXT_SCALE[cls] ?? 0);
      }
      for (const cls of Object.keys(TW_WEIGHT_SCALE)) {
        if (file.body.includes(cls)) weights.add(TW_WEIGHT_SCALE[cls] ?? 0);
      }
    }
  }

  const families = [...familyUsage.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, 4)
    .map(([family, usage_count]) => ({ family, usage_count }));

  const scale_px = [...sizes].filter((n) => n > 0).sort((a, b) => a - b);
  const sortedWeights = [...weights].filter((w) => w > 0).sort((a, b) => a - b);

  return { families, scale_px, weights: sortedWeights };
}

function hasTypoExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of TYPO_FILE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function hasClassExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of CLASS_FILE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/** Trim trailing semicolons / commas, drop empty fallbacks, take the head family. */
function normaliseFamily(s: string): string | null {
  const cleaned = s
    .trim()
    .replace(/[;,].*$/, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
  if (cleaned.length === 0 || cleaned.length > 40) return null;
  // Skip CSS variables / inherit / initial — they're not literal families.
  if (cleaned.startsWith("var(") || cleaned === "inherit" || cleaned === "initial") return null;
  return cleaned;
}
