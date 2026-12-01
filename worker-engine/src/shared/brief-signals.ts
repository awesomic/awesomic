/**
 * Pure helpers for detecting structural signals in a user-supplied brief.
 *
 * Currently exports `detectPresentationFormat` for legacy payload readers.
 *
 * Format detection is conservative: returns null on ambiguity. The caller
 * picks the default ("html"). Only an unambiguous PPTX ask flips a run into
 * native-PPTX generation.
 *
 * Tested in `__tests__/brief-signals.test.ts` (TDD per AGENTS.md § Non-negotiable implementation rules).
 */

export type PresentationFormat = "html" | "pptx";

// Strict tells — fire only when the user typed the literal product/file name.
// "editable", "slides", "deck", "presentation" alone are NOT pptx tells —
// they describe the artifact kind, not the export format.
//
// User reported in v1: a brief that never mentioned PowerPoint was generated
// as PPTX because the prompt-suggested "editable presentation" matched. The
// allowlist below is the post-fix version: only literal product names.
const PPTX_TELLS: RegExp[] = [
  /\bpptx\b/i,
  /\bpowerpoint\b/i,
  /\bpower\s?point\b/i,
  /\bms\s?powerpoint\b/i,
  /\.pptx?\b/i,
];

/**
 * Inspect a brief string for explicit format intent.
 *
 * Returns "pptx" ONLY when the user typed an unambiguous product/file name
 * ("PowerPoint", "pptx", ".ppt", ".pptx"). Otherwise returns null — caller
 * defaults to "html" (the silent default).
 *
 * There is no "html" detection path: HTML is the default, so we don't need
 * a tell for it. Returning null means "no opinion — use the default".
 */
export function detectPresentationFormat(brief: string | null | undefined): PresentationFormat | null {
  if (!brief || typeof brief !== "string") return null;
  const text = brief.trim();
  if (!text) return null;

  return PPTX_TELLS.some((re) => re.test(text)) ? "pptx" : null;
}
