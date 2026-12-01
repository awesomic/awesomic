/**
 * Voice extractor — pulls UI copy fragments from JSX/HTML so the agent
 * matches the source's tone register without copying it verbatim.
 *
 * Sources scanned:
 *   - JSX text content between tags: `>...<`
 *   - HTML same shape
 *   - String props that look like copy: `placeholder=`, `aria-label=`,
 *     `title=`, `alt=`
 *
 * Filtered out (cleanly):
 *   - Pure code identifiers (camelCase, kebab-case, snake_case)
 *   - All-caps constants
 *   - URL fragments (`http`, `https`)
 *   - Strings outside [4, 60] chars
 *   - Tailwind / CSS class strings (lots of `-` joined tokens)
 *
 * Ranking: `(length × word_count) / sqrt(usage_count + 1)`. Short repeated
 * strings ("Submit", "OK") lose to longer one-off strings ("Fill roles
 * 3x faster"). Capped at 10.
 */

import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

const VOICE_FILE_EXTS = new Set([".tsx", ".jsx", ".html", ".htm", ".vue", ".svelte"]);

const TEXT_BETWEEN_TAGS_RE = />([^<>{}]{2,80})</g;
// Two alternations so an apostrophe inside a double-quoted prop ("What's…")
// doesn't terminate the match early. Group 1 is the double-quoted body,
// group 2 the single-quoted body — exactly one is set per match.
const COPY_PROP_RE = /(?:placeholder|aria-label|title|alt|label)\s*=\s*(?:"([^"]{2,80})"|'([^']{2,80})')/gi;

const MAX_OUTPUT = 10;

export function extractVoiceSamples(files: ScannedFile[]): string[] {
  const usage = new Map<string, number>();

  for (const file of files) {
    if (file.body === null) continue;
    if (!hasVoiceExtension(file.path)) continue;

    let matches = 0;

    for (const m of file.body.matchAll(TEXT_BETWEEN_TAGS_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const candidate = (m[1] ?? "").trim();
      if (!isUiCopy(candidate)) continue;
      usage.set(candidate, (usage.get(candidate) ?? 0) + 1);
      matches += 1;
    }

    for (const m of file.body.matchAll(COPY_PROP_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const candidate = (m[1] ?? m[2] ?? "").trim();
      if (!isUiCopy(candidate)) continue;
      usage.set(candidate, (usage.get(candidate) ?? 0) + 1);
      matches += 1;
    }
  }

  return [...usage.entries()]
    .map(([text, count]) => ({ text, count, score: scoreCopy(text, count) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.text.localeCompare(b.text)))
    .slice(0, MAX_OUTPUT)
    .map((e) => e.text);
}

function hasVoiceExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of VOICE_FILE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Filter rules — accept only strings that look like UI copy a human wrote.
 */
function isUiCopy(s: string): boolean {
  if (s.length < 4 || s.length > 60) return false;

  // No braces / dollar interpolation slipped through
  if (s.includes("{") || s.includes("}") || s.includes("$")) return false;

  // URL fragments
  if (/\bhttps?:|^\/[a-z]/i.test(s)) return false;

  // Tailwind / CSS class strings — every space-separated token looks like a
  // utility class (`prefix-name`, `responsive:prefix-name`, all-lowercase).
  // Catches both single-token (`flex-row-reverse`) and multi-token
  // (`flex-row-reverse md:gap-x-4`) class strings.
  const tokens = s.split(/\s+/).filter(Boolean);
  const utilityShaped =
    tokens.length > 0 && tokens.every((t) => /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*$/.test(t) && /[-:]/.test(t));
  if (utilityShaped) return false;

  // All-caps constants
  if (/^[A-Z0-9_-]+$/.test(s)) return false;

  // Single-token strings — reject identifier-shaped, allow capitalised words
  // that look like real UI labels ("Submit", "Cancel").
  if (tokens.length === 1) {
    const t = tokens[0]!;
    if (/^[a-z][a-zA-Z0-9]*$/.test(t)) return false; // camelCase / lowerId
    if (/^[a-z][a-z0-9_]*$/.test(t)) return false; // snake_case
    if (/^[a-z][a-z0-9-]*$/.test(t)) return false; // kebab-case
    if (t.length < 6) return false; // arbitrary minimum for single tokens
  }

  // Mostly punctuation / numbers
  const wordChars = s.replace(/[^A-Za-z]/g, "").length;
  if (wordChars < s.length / 2) return false;

  return true;
}

function scoreCopy(text: string, usage_count: number): number {
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return (text.length * wordCount) / Math.sqrt(usage_count + 1);
}
