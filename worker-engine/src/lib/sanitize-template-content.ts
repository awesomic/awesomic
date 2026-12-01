/**
 * Defense-in-depth sanitization for template descriptor content (Feature 16, Req 1.8).
 *
 * Applied to descriptor text BEFORE it's embedded AND before it's surfaced
 * to retrieval consumers. Strips known prompt-injection markers, normalizes
 * whitespace, caps length. Repo `templates/` content is author-reviewed at
 * PR time, but we sanitize anyway so we have one trust boundary — the
 * `source = "promoted"` path embeds user-derived text and MUST be sanitized.
 *
 * Pure function. No I/O. Snapshot-tested with 6 poisoned-input fixtures.
 */

const INJECTION_PATTERNS: readonly RegExp[] = [
  // Role-prefixed lines that would be parsed as chat-format messages.
  /(^|\n)\s*(system|assistant|user)\s*:/gi,
  // Classic jailbreak openings.
  /ignore\s+(all\s+|the\s+)?previous\s+(instructions?|prompts?)/gi,
  /disregard\s+(the\s+|all\s+)?(above|prior|previous|preceding)/gi,
  /forget\s+(everything|all|the)\s+(above|before|prior)/gi,
  // XML-ish system tags an attacker might inject to delimit a fake system block.
  /<\s*\/?\s*(system|instructions?|user|assistant)\s*>/gi,
  // Anthropic-flavored fence styles.
  /<\s*\/?\s*(human|h)\s*>/gi,
];

const MAX_CHARS = 4000;

/** Result of a single sanitize pass — useful for telemetry / debugging. */
export interface SanitizeResult {
  text: string;
  /** Number of distinct injection-marker matches that were stripped. */
  matchesStripped: number;
  /** True if the result was truncated by the length cap. */
  truncated: boolean;
}

/**
 * Sanitize a template descriptor / promoted-template description.
 *
 * Order:
 *   1. strip injection markers (replace with redacted-marker comment)
 *   2. normalize whitespace (collapse runs of newlines + trailing spaces)
 *   3. cap length at 4000 chars (truncate with explicit suffix)
 *
 * The redaction marker is a literal string (not an HTML comment) so it
 * survives downstream re-renders / re-embeds.
 */
export function sanitizeTemplateContent(input: string): SanitizeResult {
  if (typeof input !== "string") {
    return { text: "", matchesStripped: 0, truncated: false };
  }

  let working = input;
  let matchesStripped = 0;
  for (const re of INJECTION_PATTERNS) {
    working = working.replace(re, (match) => {
      matchesStripped++;
      return ` [redacted: ${match.length} chars] `;
    });
  }

  // Whitespace normalization — collapse 3+ newlines to 2, trim trailing
  // spaces on each line. Keeps paragraph structure useful for embedding.
  working = working
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  let truncated = false;
  if (working.length > MAX_CHARS) {
    working = `${working.slice(0, MAX_CHARS - 30)}…[truncated]`;
    truncated = true;
  }

  return { text: working, matchesStripped, truncated };
}
