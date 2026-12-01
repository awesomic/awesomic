/**
 * PowerPoint-safe font allowlist.
 *
 * Single source of truth for fonts the native-PPTX role may emit. These are
 * fonts pre-installed on every PowerPoint installation (Windows + macOS), so
 * the produced .pptx renders identically anywhere without font embedding.
 *
 * Mirrored in Python at `sidecars/pptx/fonts.py` — keep in sync. The shared
 * constant test (`__tests__/font-allowlist-parity.test.ts`) verifies parity.
 *
 * Why no Google Fonts pack: shipping non-system fonts requires either (a)
 * embedding them into every .pptx (~500KB+ overhead, OOXML font-list rewrite,
 * licensing nuance) or (b) telling users to install fonts. Both create the
 * "risk" the user asked us to avoid. PPT-safe fonts have zero risk and a
 * defensible visual range. Custom font embedding is deferred to a v2 PR.
 *
 * The matching `ui/src/lib/font-allowlist.ts` mirror powers @font-face for
 * the SlideSpec live preview so the canvas matches what the .pptx renders.
 */

export const PPT_SAFE_FONTS = [
  // Sans-serif
  "Arial",
  "Calibri",
  "Verdana",
  "Tahoma",
  // Serif
  "Times New Roman",
  "Georgia",
  "Cambria",
  // Mono
  "Courier New",
  "Consolas",
] as const;

export type PptSafeFont = (typeof PPT_SAFE_FONTS)[number];

/** Default body font when LLM omits a fontFamily. Calibri is PowerPoint's own default. */
export const DEFAULT_PPT_FONT: PptSafeFont = "Calibri";

/**
 * Resolve a fontFamily string to a safe value. Accepts a CSS font stack
 * ("Arial, sans-serif") and picks the first allowlisted token. Falls back to
 * `DEFAULT_PPT_FONT` if no token is in the allowlist.
 */
export function resolveSafeFont(fontFamily: string | null | undefined): PptSafeFont {
  if (!fontFamily || typeof fontFamily !== "string") return DEFAULT_PPT_FONT;
  const tokens = fontFamily.split(",").map((t) => t.trim().replace(/^["']|["']$/g, ""));
  for (const token of tokens) {
    const match = (PPT_SAFE_FONTS as readonly string[]).find((f) => f.toLowerCase() === token.toLowerCase());
    if (match) return match as PptSafeFont;
  }
  return DEFAULT_PPT_FONT;
}

export function isAllowedFont(fontFamily: string | null | undefined): boolean {
  if (!fontFamily || typeof fontFamily !== "string") return false;
  const trimmed = fontFamily
    .split(",")[0]
    ?.trim()
    .replace(/^["']|["']$/g, "");
  if (!trimmed) return false;
  return (PPT_SAFE_FONTS as readonly string[]).some((f) => f.toLowerCase() === trimmed.toLowerCase());
}
