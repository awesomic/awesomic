import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { tooltipOpensOnFocus } from "../tooltip";

describe("tooltipOpensOnFocus", () => {
  it("keeps Radix's focus behaviour for a mouse", () => {
    expect(tooltipOpensOnFocus(false, "pointer")).toBe(true);
    expect(tooltipOpensOnFocus(false, "keyboard")).toBe(true);
  });

  it("opens from focus on a touch screen only when the keyboard moved it", () => {
    expect(tooltipOpensOnFocus(true, "pointer")).toBe(false);
    expect(tooltipOpensOnFocus(true, "keyboard")).toBe(true);
  });
});

// Reads the stylesheet directly (no `@/` alias), like the Mira marker contract.
const touchCss = readFileSync(resolve(import.meta.dir, "../../../styles/mira-touch.css"), "utf8");

describe("mira-touch.css", () => {
  it("only ever applies to a coarse pointer, so a desktop with a mouse never changes", () => {
    const queries = [...touchCss.matchAll(/@media ([^{]+)\{/g)].map((match) => match[1] ?? "");
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      for (const clause of query.split(",")) expect(clause).toContain("(pointer: coarse)");
    }
  });

  it("is imported between the phone sizes and the app styles", () => {
    const indexCss = readFileSync(resolve(import.meta.dir, "../../../index.css"), "utf8");
    expect(indexCss.indexOf('@import "./styles/mira-touch.css"')).toBeGreaterThan(
      indexCss.indexOf('@import "./styles/mira-phone.css"'),
    );
  });
});
