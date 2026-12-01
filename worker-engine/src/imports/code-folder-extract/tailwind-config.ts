/**
 * Tailwind config extractor — locates `tailwind.config.{js,ts,mjs,cjs}`
 * if present and pulls custom palette entries from `theme.colors` and
 * `theme.extend.colors`. Output is a `{className: hex}` map that the
 * colors extractor merges into its lookup table — custom palette beats
 * Tailwind v3 defaults.
 *
 * v1 scope: regex-only. The config is JS so a real parse would need
 * acorn or similar — too heavy for a hot path. The regex catches the
 * common forms `[KEY]: "[VALUE]"` and `[KEY]: '[VALUE]'`. Nested objects
 * (custom shade scales like `brand: { 500: "#abc" }`) yield entries like
 * `brand-500` per Tailwind's class generation — we reconstruct that
 * shape during traversal.
 */

import type { ScannedFile } from "./types.ts";

const KV_RE = /['"]?([A-Za-z][A-Za-z0-9_-]*)['"]?\s*:\s*(?:['"]([^'"]+)['"]|\{([^{}]*)\})/g;
const COLORS_BLOCK_RE = /colors\s*:\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/;

const CONFIG_BASE_PATTERNS = ["tailwind.config.js", "tailwind.config.ts", "tailwind.config.mjs", "tailwind.config.cjs"];

export function extractTailwindConfig(files: ScannedFile[]): Record<string, string> {
  const out: Record<string, string> = {};

  for (const file of files) {
    if (file.body === null) continue;
    const base = file.path.toLowerCase().split("/").pop() ?? "";
    if (!CONFIG_BASE_PATTERNS.some((p) => base === p)) continue;

    // Find a `colors: { ... }` block — captures the literal block body.
    const block = file.body.match(COLORS_BLOCK_RE);
    if (!block) continue;
    const body = block[1] ?? "";

    // First pass — direct string values (`primary: "#abc"`)
    KV_RE.lastIndex = 0;
    for (const m of body.matchAll(KV_RE)) {
      const key = m[1] ?? "";
      const value = m[2];
      const nested = m[3];
      if (value && /^#[0-9a-fA-F]{3,8}$/.test(value)) {
        out[key.toLowerCase()] = normaliseHex(value);
      } else if (nested) {
        // Nested shade scale: `brand: { 500: "#abc", 600: "#def" }`
        for (const n of nested.matchAll(/['"]?(\d{1,3}|[A-Za-z][A-Za-z0-9_-]*)['"]?\s*:\s*['"]([^'"]+)['"]/g)) {
          const shade = n[1] ?? "";
          const v = n[2] ?? "";
          if (/^#[0-9a-fA-F]{3,8}$/.test(v)) {
            out[`${key.toLowerCase()}-${shade}`] = normaliseHex(v);
          }
        }
      }
    }
  }

  return out;
}

function normaliseHex(s: string): string {
  const digits = s.replace(/^#/, "").toLowerCase();
  if (digits.length === 3) {
    return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
  }
  if (digits.length === 4) return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
  if (digits.length === 6) return `#${digits}`;
  if (digits.length === 8) return `#${digits.slice(0, 6)}`;
  return `#${digits.padEnd(6, "0").slice(0, 6)}`;
}
