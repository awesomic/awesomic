/**
 * Color extractor — sweeps source/CSS for hex / rgb / hsl literals + Tailwind
 * v3 utility classes. Output is normalised lowercase `#rrggbb` ranked by
 * usage_count desc. RGBA / HSLA inputs lose alpha (alpha is a usage signal,
 * not a palette token).
 *
 * v1 deliberate scope: literal colors + Tailwind v3 default palette only.
 * Custom Tailwind palettes are merged in by `./tailwind-config.ts` before
 * the renderer runs — the orchestrator passes a pre-resolved class→hex map
 * via `extraTailwindColors` so this module stays a pure derivation.
 *
 * NOT in v1 (tracked as follow-ups in the plan):
 *   - CSS custom property resolution (`var(--color-primary)`)
 *   - styled-components / emotion theme resolution
 *   - Tailwind arbitrary values like `bg-[#abc]` (regex would need bracket
 *     parsing; rare enough to defer)
 */

import type { ColorToken } from "@/shared/types/code-folder-design-tokens.ts";
import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

const HEX_RE = /#([0-9a-f]{3,8})\b/gi;
const RGB_RE = /rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+\s*)?\s*\)/gi;
const HSL_RE =
  /hsla?\(\s*(\d{1,3})(?:deg|rad|turn)?\s*[,\s]\s*(\d{1,3})%?\s*[,\s]\s*(\d{1,3})%?(?:\s*[,/]\s*[\d.]+\s*)?\s*\)/gi;

const COLOR_FILE_EXTS = new Set([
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

/**
 * Tailwind v3 default palette — top 50 of the most-used color/shade pairs.
 * Not exhaustive (Tailwind ships ~220), but covers the colors that appear
 * in real-world generated apps. Custom palettes from `tailwind.config.*`
 * override these — see the comment block at the top of this file.
 *
 * Format: `{color}-{shade}` → lowercase 7-char hex. Lowercased keys so the
 * lookup is `palette[match[1].toLowerCase()]`.
 */
const TAILWIND_V3_DEFAULTS: Record<string, string> = {
  // Slate
  "slate-50": "#f8fafc",
  "slate-100": "#f1f5f9",
  "slate-200": "#e2e8f0",
  "slate-300": "#cbd5e1",
  "slate-400": "#94a3b8",
  "slate-500": "#64748b",
  "slate-600": "#475569",
  "slate-700": "#334155",
  "slate-800": "#1e293b",
  "slate-900": "#0f172a",
  // Gray
  "gray-50": "#f9fafb",
  "gray-100": "#f3f4f6",
  "gray-200": "#e5e7eb",
  "gray-300": "#d1d5db",
  "gray-400": "#9ca3af",
  "gray-500": "#6b7280",
  "gray-600": "#4b5563",
  "gray-700": "#374151",
  "gray-800": "#1f2937",
  "gray-900": "#111827",
  // Zinc
  "zinc-100": "#f4f4f5",
  "zinc-500": "#71717a",
  "zinc-900": "#18181b",
  // Red
  "red-100": "#fee2e2",
  "red-400": "#f87171",
  "red-500": "#ef4444",
  "red-600": "#dc2626",
  "red-700": "#b91c1c",
  // Orange
  "orange-400": "#fb923c",
  "orange-500": "#f97316",
  // Amber
  "amber-400": "#fbbf24",
  "amber-500": "#f59e0b",
  // Yellow
  "yellow-400": "#facc15",
  "yellow-500": "#eab308",
  // Green
  "green-400": "#4ade80",
  "green-500": "#22c55e",
  "green-600": "#16a34a",
  "green-700": "#15803d",
  // Emerald
  "emerald-500": "#10b981",
  // Teal
  "teal-400": "#2dd4bf",
  "teal-500": "#14b8a6",
  // Cyan
  "cyan-500": "#06b6d4",
  // Sky
  "sky-400": "#38bdf8",
  "sky-500": "#0ea5e9",
  // Blue
  "blue-100": "#dbeafe",
  "blue-400": "#60a5fa",
  "blue-500": "#3b82f6",
  "blue-600": "#2563eb",
  "blue-700": "#1d4ed8",
  // Indigo
  "indigo-500": "#6366f1",
  "indigo-600": "#4f46e5",
  // Violet
  "violet-500": "#8b5cf6",
  // Purple
  "purple-400": "#c084fc",
  "purple-500": "#a855f7",
  "purple-600": "#9333ea",
  // Fuchsia
  "fuchsia-500": "#d946ef",
  // Pink
  "pink-400": "#f472b6",
  "pink-500": "#ec4899",
  // Rose
  "rose-500": "#f43f5e",
  // Plain
  black: "#000000",
  white: "#ffffff",
};

/**
 * Tailwind utility prefixes that take a color value. Cheap regex-friendly
 * list — covers the ~95% case (`bg-`, `text-`, `border-`, `ring-`, etc.).
 */
const TW_PREFIXES =
  "(?:bg|text|border|ring|outline|divide|placeholder|caret|fill|stroke|from|via|to|accent|decoration)";
const TW_CLASS_RE = new RegExp(`\\b${TW_PREFIXES}-([a-z]+(?:-\\d{2,3})?)\\b`, "g");

interface ExtractColorsOptions {
  /** Custom Tailwind palette merged in from `tailwind.config.*`. */
  extraTailwindColors?: Record<string, string>;
}

/**
 * Pull all color tokens from the scanned file set.
 */
export function extractColors(files: ScannedFile[], options: ExtractColorsOptions = {}): ColorToken[] {
  const palette: Record<string, string> = { ...TAILWIND_V3_DEFAULTS, ...options.extraTailwindColors };

  // hex → { count, sources }
  const usage = new Map<string, { count: number; sources: Set<string> }>();

  for (const file of files) {
    if (file.body === null) continue;
    if (!hasColorExtension(file.path)) continue;

    let matches = 0;
    const record = (hex: string): void => {
      const norm = normaliseHex(hex);
      if (!norm) return;
      const entry = usage.get(norm) ?? { count: 0, sources: new Set<string>() };
      entry.count += 1;
      if (entry.sources.size < 3) entry.sources.add(file.path);
      usage.set(norm, entry);
      matches += 1;
    };

    // Hex
    for (const m of file.body.matchAll(HEX_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      record(`#${m[1]}`);
    }
    // RGB(A)
    if (matches < MAX_MATCHES_PER_FILE) {
      for (const m of file.body.matchAll(RGB_RE)) {
        if (matches >= MAX_MATCHES_PER_FILE) break;
        const r = clampByte(m[1]);
        const g = clampByte(m[2]);
        const b = clampByte(m[3]);
        if (r === null || g === null || b === null) continue;
        record(rgbToHex(r, g, b));
      }
    }
    // HSL(A)
    if (matches < MAX_MATCHES_PER_FILE) {
      for (const m of file.body.matchAll(HSL_RE)) {
        if (matches >= MAX_MATCHES_PER_FILE) break;
        const h = Number(m[1]);
        const s = Number(m[2]);
        const l = Number(m[3]);
        if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) continue;
        const { r, g, b } = hslToRgb(h % 360, clamp(s, 0, 100) / 100, clamp(l, 0, 100) / 100);
        record(rgbToHex(r, g, b));
      }
    }
    // Tailwind class sweep — only for files where classes can live
    if (matches < MAX_MATCHES_PER_FILE && classFileExts(file.path)) {
      for (const m of file.body.matchAll(TW_CLASS_RE)) {
        if (matches >= MAX_MATCHES_PER_FILE) break;
        const key = (m[1] ?? "").toLowerCase();
        const hex = palette[key];
        if (!hex) continue;
        record(hex);
      }
    }
  }

  // Drop pure white/black if rare — they're noise unless they're the actual palette.
  if (usage.size > 20) {
    for (const k of ["#ffffff", "#000000"]) {
      const v = usage.get(k);
      if (v && v.count === 1) usage.delete(k);
    }
  }

  // Top 12 by usage_count desc, tie-break by hex asc (deterministic snapshots).
  const ranked = [...usage.entries()]
    .map(([hex, v]) => ({ hex, usage_count: v.count, sources: [...v.sources].sort() }))
    .sort((a, b) => (b.usage_count !== a.usage_count ? b.usage_count - a.usage_count : a.hex.localeCompare(b.hex)));

  return ranked.slice(0, 12);
}

function hasColorExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of COLOR_FILE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function classFileExts(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".html") ||
    lower.endsWith(".htm") ||
    lower.endsWith(".vue") ||
    lower.endsWith(".svelte")
  );
}

/**
 * Normalise a hex literal into lowercase `#rrggbb`. Returns null on malformed
 * input (5 / 7 hex digits, etc.).
 */
function normaliseHex(s: string): string | null {
  const m = s.match(/^#([0-9a-f]{3,8})$/i);
  if (!m) return null;
  const digits = (m[1] ?? "").toLowerCase();
  if (digits.length === 3) {
    return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
  }
  if (digits.length === 4) {
    // RGBA short — drop alpha
    return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
  }
  if (digits.length === 6) {
    return `#${digits}`;
  }
  if (digits.length === 8) {
    // RRGGBBAA — drop alpha
    return `#${digits.slice(0, 6)}`;
  }
  return null;
}

function clampByte(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return clamp(Math.round(n), 0, 255);
}

function clamp(n: number, lo: number, hi: number): number {
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function toHex(n: number): string {
  return clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
}

/**
 * Convert HSL → RGB. h in [0, 360), s/l in [0, 1]. Standard CSS algo
 * — matches what browsers compute, no third-party dependency.
 */
function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}
