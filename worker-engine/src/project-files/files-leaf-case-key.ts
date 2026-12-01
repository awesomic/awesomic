/**
 * A case key Postgres can compute the same way in any database locale, so a
 * query can select the files whose name matches a requested `foldProjectPath`
 * leaf without reading every file name in the project.
 *
 * The key maps each code point to its single-code-point lowercase, plus the
 * three cases where `toLocaleLowerCase("en-US")` is not per code point: final
 * sigma (`ς` keys as `σ`), `İ` (keys as `i`) and the combining dot above it
 * lowercases to (dropped). So for any string `s`,
 * `filesLeafCaseKey(s) === filesLeafCaseKey(s.toLocaleLowerCase("en-US"))`:
 * a name whose fold equals a requested leaf always has that leaf's key. Equal
 * keys are only a candidate; `foldProjectPath` still decides.
 *
 * Postgres `lower()` follows the database's ctype (a C-locale database lowers
 * only ASCII), so the query uses `translate()` with an explicit table instead,
 * which is locale-independent.
 */

const COMBINING_DOT_ABOVE = "̇";

function keyOfCodePoint(char: string): string {
  if (char === "ς") return "σ";
  if (char === "İ") return "i";
  if (char === COMBINING_DOT_ABOVE) return "";
  const lower = char.toLowerCase();
  return [...lower].length === 1 ? lower : char;
}

export function filesLeafCaseKey(leaf: string): string {
  return [...leaf].map(keyOfCodePoint).join("");
}

/** Every code point whose key differs from itself, grouped by that key. Built once. */
let preimagesByKey: Map<string, string[]> | null = null;
function preimages(): Map<string, string[]> {
  if (preimagesByKey) return preimagesByKey;
  const byKey = new Map<string, string[]>();
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCodePoint(code);
    const key = keyOfCodePoint(char);
    if (key === char || key === "") continue;
    byKey.set(key, [...(byKey.get(key) ?? []), char]);
  }
  preimagesByKey = byKey;
  return byKey;
}

/**
 * The parameters for `translate(normalize(leaf, NFC), from, to) = ANY(keys)`.
 * The table maps only code points whose key occurs in a requested key, so it
 * stays small; a code point it leaves alone can never be part of a match,
 * because every requested key consists of keys, which map to themselves. The
 * combining dot above is listed last in `from` with no `to`, so it is dropped.
 */
export function filesLeafCaseKeyQuery(leaves: Iterable<string>): { keys: string[]; from: string; to: string } {
  const keys = [...new Set([...leaves].map(filesLeafCaseKey))];
  const wantedChars = new Set(keys.flatMap((key) => [...key]));
  const table = preimages();
  let from = "";
  let to = "";
  for (const char of wantedChars) {
    for (const source of table.get(char) ?? []) {
      from += source;
      to += char;
    }
  }
  return { keys, from: from + COMBINING_DOT_ABOVE, to };
}
