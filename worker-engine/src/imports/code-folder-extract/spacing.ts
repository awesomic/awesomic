/**
 * Spacing extractor — sweeps margin/padding/gap/inset values from CSS,
 * plus Tailwind `m-{n}` / `p-{n}` / `gap-{n}` / `space-{x|y}-{n}`
 * utility classes (multiplied by 4 — Tailwind's default 1 unit = 4 px).
 *
 * Output: sorted ascending, deduped px values. Capped at 8 most-common
 * values so the prompt stays focused. Tracks usage_count internally for
 * the ranking but the public output is a plain `number[]` per the schema.
 *
 * Skipped values (cleanly):
 *   - `auto`, fractional widths, `initial`, `inherit` — not literal spacing
 *   - Tailwind arbitrary brackets `m-[37px]` — would need bracket parsing,
 *     deferred to v2
 *   - Negative values (`-mt-2`) — direction is a layout concern, not a
 *     spacing-scale concern
 */

import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

const SPACING_PROP_RE = /(?:margin|padding|gap|inset|top|right|bottom|left)(?:-[a-z]+)?\s*:\s*([^;{}\n]+)/gi;
const VALUE_RE = /(\d+(?:\.\d+)?)(rem|em|px)\b/gi;

const TW_SPACING_RE = /\b(?:[mp][trblxy]?|gap|space-[xy]|inset)-(\d+(?:\.\d+)?)\b/g;

const SPACING_FILE_EXTS = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".tsx",
  ".jsx",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
]);

const CLASS_FILE_EXTS = new Set([".tsx", ".jsx", ".html", ".htm", ".vue", ".svelte"]);

const MAX_OUTPUT = 8;

export function extractSpacing(files: ScannedFile[]): number[] {
  const usage = new Map<number, number>();

  for (const file of files) {
    if (file.body === null) continue;
    if (!hasSpacingExtension(file.path)) continue;

    let matches = 0;

    for (const m of file.body.matchAll(SPACING_PROP_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const value = m[1] ?? "";
      for (const v of value.matchAll(VALUE_RE)) {
        const n = Number(v[1]);
        const unit = (v[2] ?? "").toLowerCase();
        if (!Number.isFinite(n) || n <= 0) continue;
        const px = unit === "rem" || unit === "em" ? Math.round(n * 16) : Math.round(n);
        if (px > 0 && px <= 400) usage.set(px, (usage.get(px) ?? 0) + 1);
        matches += 1;
        if (matches >= MAX_MATCHES_PER_FILE) break;
      }
    }

    if (matches < MAX_MATCHES_PER_FILE && hasClassExtension(file.path)) {
      for (const m of file.body.matchAll(TW_SPACING_RE)) {
        if (matches >= MAX_MATCHES_PER_FILE) break;
        const n = Number(m[1]);
        if (!Number.isFinite(n) || n <= 0) continue;
        const px = Math.round(n * 4);
        if (px > 0 && px <= 400) usage.set(px, (usage.get(px) ?? 0) + 1);
        matches += 1;
      }
    }
  }

  // Top by usage_count desc, then ascending px for stable output, capped at 8.
  return [...usage.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
    .slice(0, MAX_OUTPUT)
    .map(([px]) => px)
    .sort((a, b) => a - b);
}

function hasSpacingExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of SPACING_FILE_EXTS) {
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
