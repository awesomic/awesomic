/**
 * Cross-language parity check: TS allowlist == Python allowlist.
 *
 * Reads `sidecars/pptx/fonts.py` as text, extracts the PPT_SAFE_FONTS tuple,
 * and asserts set equality with the TS constant. Both the role prompt (PR3)
 * and the live preview's @font-face (PR4) depend on this invariant.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PPT_FONT, PPT_SAFE_FONTS } from "../font-allowlist.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const PY_FONTS = join(REPO_ROOT, "sidecars", "pptx", "fonts.py");

function extractPyAllowlist(): string[] {
  const src = readFileSync(PY_FONTS, "utf8");
  const tupleMatch = src.match(/PPT_SAFE_FONTS:\s*tuple\[str,\s*\.\.\.\]\s*=\s*\(([\s\S]*?)\)/);
  if (!tupleMatch || !tupleMatch[1]) throw new Error("could not find PPT_SAFE_FONTS in fonts.py");
  return [...tupleMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "").filter(Boolean);
}

function extractPyDefault(): string {
  const src = readFileSync(PY_FONTS, "utf8");
  const m = src.match(/DEFAULT_PPT_FONT:\s*str\s*=\s*"([^"]+)"/);
  if (!m || !m[1]) throw new Error("could not find DEFAULT_PPT_FONT in fonts.py");
  return m[1];
}

describe("TS ↔ Python font allowlist parity", () => {
  test("PPT_SAFE_FONTS — same set, same order", () => {
    const py = extractPyAllowlist();
    expect(py).toEqual([...PPT_SAFE_FONTS]);
  });

  test("DEFAULT_PPT_FONT matches", () => {
    expect(extractPyDefault()).toBe(DEFAULT_PPT_FONT);
  });
});
