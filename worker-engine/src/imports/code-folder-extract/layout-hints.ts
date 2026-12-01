/**
 * Layout-hints extractor — detects whether the source folder is mobile-bound
 * so the renderer can emit a platform-mismatch warning. The underlying signals
 * (max-width, phone-frame class, react-native deps) become token fields the
 * renderer surfaces inline.
 */

import type { LayoutHints } from "@/shared/types/code-folder-design-tokens.ts";
import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

const MAX_WIDTH_RE = /max-width\s*:\s*(\d+)px/gi;
const BREAKPOINT_RE = /@media\s*\(\s*min-width\s*:\s*(\d+)px\s*\)/gi;
const PHONE_FRAME_RE = /(phone[-_]?frame|mobile[-_]?frame|device[-_]?frame)/i;
const RESPONSIVE_CLASS_RE = /\b(?:sm|md|lg|xl|2xl):[a-z][a-z0-9-]*\b/;

const MOBILE_MAX_WIDTH_PX = 480;

const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const CLASS_EXTS = new Set([".tsx", ".jsx", ".html", ".htm", ".vue", ".svelte"]);

export function extractLayoutHints(files: ScannedFile[]): LayoutHints {
  const maxWidths = new Set<number>();
  const breakpoints = new Set<number>();
  let hasPhoneFrame = false;
  let hasResponsive = false;

  for (const file of files) {
    if (file.body === null) continue;
    const lower = file.path.toLowerCase();
    let matches = 0;

    if (hasExt(lower, STYLE_EXTS)) {
      for (const m of file.body.matchAll(MAX_WIDTH_RE)) {
        if (matches >= MAX_MATCHES_PER_FILE) break;
        const px = Number.parseInt(m[1] ?? "", 10);
        if (Number.isFinite(px) && px > 0 && px <= 4000) maxWidths.add(px);
        matches += 1;
      }
      if (matches < MAX_MATCHES_PER_FILE) {
        for (const m of file.body.matchAll(BREAKPOINT_RE)) {
          if (matches >= MAX_MATCHES_PER_FILE) break;
          const px = Number.parseInt(m[1] ?? "", 10);
          if (Number.isFinite(px) && px > 0 && px <= 4000) breakpoints.add(px);
          matches += 1;
        }
      }
    }

    if (hasExt(lower, CLASS_EXTS) || hasExt(lower, STYLE_EXTS)) {
      if (PHONE_FRAME_RE.test(file.body)) hasPhoneFrame = true;
    }

    if (hasExt(lower, CLASS_EXTS)) {
      if (RESPONSIVE_CLASS_RE.test(file.body)) hasResponsive = true;
    }
  }

  const max_widths_px = [...maxWidths].sort((a, b) => a - b);
  const breakpoints_px = [...breakpoints].sort((a, b) => a - b);

  // Mobile-bound: a narrow max-width AND no responsive classes / breakpoints
  // suggesting a desktop alternative layout.
  const narrowest = max_widths_px[0] ?? Number.POSITIVE_INFINITY;
  const hasDesktopBreakpoint = breakpoints_px.some((px) => px >= 768);
  const is_mobile_bound = narrowest <= MOBILE_MAX_WIDTH_PX && !hasResponsive && !hasDesktopBreakpoint;

  return {
    max_widths_px,
    breakpoints_px,
    is_mobile_bound,
    has_phone_frame_class: hasPhoneFrame,
    has_responsive_classes: hasResponsive,
  };
}

function hasExt(lowerPath: string, exts: Set<string>): boolean {
  for (const ext of exts) {
    if (lowerPath.endsWith(ext)) return true;
  }
  return false;
}
