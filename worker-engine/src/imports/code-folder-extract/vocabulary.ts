/**
 * Vocabulary extractor — pulls taxonomy-shaped string arrays from
 * data/state files. Recovers signal like `categories: ["now", "next",
 * "later"]` so the agent preserves the user's domain language even when
 * the rest of the source is just a generic React app.
 *
 * Match shape: `KEY: ["a","b","c"]` or `KEY = ["a","b","c"]` where:
 *   - all elements are short strings (2–20 chars each)
 *   - array length is 2–10 (above looks like a giant lookup, not taxonomy)
 *   - elements look like labels (no special chars beyond -_,./')
 *
 * Capped at 5 keys total so the prompt doesn't drown in unrelated string
 * lists. Keys ranked by signal: shorter array length wins ties (taxonomy
 * is usually 3–5 entries).
 */

import { MAX_MATCHES_PER_FILE, type ScannedFile } from "./types.ts";

/**
 * Match `KEY = [ "a", "b" ]` and `KEY: [ "a", "b" ]` in JS/TS sources.
 * Group 1: identifier; group 2: array body (without brackets).
 */
const ARRAY_LITERAL_RE =
  /\b([A-Z_a-z][A-Za-z0-9_]{1,30})\s*[:=]\s*(?:as\s+const\s+)?\[\s*((?:["'][^"']{1,30}["']\s*,?\s*){2,10})\]/g;

const VOCAB_FILE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const MAX_OUTPUT = 5;

interface VocabularyEntry {
  key: string;
  values: string[];
}

export function extractVocabulary(files: ScannedFile[]): VocabularyEntry[] {
  const seen = new Map<string, string[]>();

  for (const file of files) {
    if (file.body === null) continue;
    if (!hasVocabExtension(file.path)) continue;

    let matches = 0;

    for (const m of file.body.matchAll(ARRAY_LITERAL_RE)) {
      if (matches >= MAX_MATCHES_PER_FILE) break;
      const key = m[1] ?? "";
      const arrayBody = m[2] ?? "";
      const values = parseArrayValues(arrayBody);
      if (!isTaxonomyShaped(values)) continue;
      if (seen.has(key)) continue; // first occurrence wins
      seen.set(key, values);
      matches += 1;
    }
  }

  return [...seen.entries()]
    .map(([key, values]) => ({ key, values, score: scoreVocab(values) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.key.localeCompare(b.key)))
    .slice(0, MAX_OUTPUT)
    .map((e) => ({ key: e.key, values: e.values }));
}

function hasVocabExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of VOCAB_FILE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function parseArrayValues(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/["']([^"']{1,30})["']/g)) {
    const v = (m[1] ?? "").trim();
    if (v.length > 0) out.push(v);
  }
  return out;
}

function isTaxonomyShaped(values: string[]): boolean {
  if (values.length < 2 || values.length > 10) return false;
  for (const v of values) {
    if (v.length < 1 || v.length > 20) return false;
    // Allow letters, digits, spaces, and a small punctuation set typical of labels
    if (!/^[A-Za-z0-9 _\-./']+$/.test(v)) return false;
  }
  return true;
}

/**
 * Score: shorter arrays win (taxonomy is usually 3-5). Length 3 best,
 * fall off in either direction.
 */
function scoreVocab(values: string[]): number {
  const ideal = 4;
  const dist = Math.abs(values.length - ideal);
  return 100 - dist * 5;
}
