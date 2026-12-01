import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Bidirectional guard for the Mira theme contract.
//
// Primitives emit `cn-*` marker classes; `src/styles/mira.css` styles those markers
// under `.style-mira`. The per-primitive cva tests lock the "cva emits the marker"
// half. This locks the other half: every `cn-*` marker referenced anywhere in the app
// must have a matching rule in mira.css — so deleting/renaming a mira.css rule (or
// adding a marker with no rule) fails CI instead of silently de-theming a surface in
// the running app. Reads files directly (no `@/` alias) to avoid the bun-test alias flake.

const srcDir = resolve(import.meta.dir, "../../.."); // ui/src
const miraCss = readFileSync(resolve(srcDir, "styles/mira.css"), "utf8");
const maiaCss = readFileSync(resolve(srcDir, "styles/maia.css"), "utf8");

// cn-* classes that have a rule in mira.css, e.g. `.cn-button-variant-default {`
const defined = new Set([...miraCss.matchAll(/\.(cn-[a-z0-9-]+)/g)].map((m) => m[1]));
// cn-* classes that have a rule in maia.css, the style a `style-maia` surface renders in.
const maiaDefined = new Set([...maiaCss.matchAll(/\.(cn-[a-z0-9-]+)/g)].map((m) => m[1]));

// cn-* classes referenced in app source (className string literals), with first usage site.
const referenced = new Map<string, string>();
const glob = new Bun.Glob("**/*.{ts,tsx}");
for (const rel of glob.scanSync({ cwd: srcDir })) {
  if (rel.includes("__tests__") || rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) continue;
  if (rel.startsWith("components/ui/")) continue;
  const text = readFileSync(resolve(srcDir, rel), "utf8");
  for (const m of text.matchAll(/\bcn-[a-z0-9-]+/g)) {
    if (!referenced.has(m[0])) referenced.set(m[0], rel);
  }
}

describe("Mira cn-* marker contract", () => {
  it("every cn-* marker used in the app has a matching rule in mira.css", () => {
    const orphans = [...referenced.entries()]
      .filter(([cls]) => !defined.has(cls))
      .map(([cls, file]) => `${cls} (first used in src/${file})`);
    expect(orphans).toEqual([]);
  });

  it("mira.css defines the live primitive families", () => {
    for (const family of [
      "cn-button",
      "cn-card",
      "cn-badge",
      "cn-skeleton",
      "cn-toggle",
      "cn-toggle-group",
      "cn-input",
      "cn-textarea",
    ]) {
      expect(defined.has(family)).toBe(true);
    }
  });
});

describe("Maia cn-* marker parity", () => {
  // A `style-maia` surface gets no Mira rule at all (mira.css skips it), so a
  // marker Mira styles but Maia does not would render unstyled there.
  it("maia.css styles every marker mira.css styles", () => {
    const missing = [...defined].filter((cls) => !maiaDefined.has(cls)).sort();
    expect(missing).toEqual([]);
  });

  it("every mira.css marker rule skips Maia surfaces", () => {
    const unguarded = miraCss
      .split("\n")
      .filter((line) => /^ {2}\.cn-[^{]*(\{|,)$/.test(line))
      .filter((line) => !line.includes(":not(:where(.style-maia *))"));
    expect(unguarded).toEqual([]);
  });
});
