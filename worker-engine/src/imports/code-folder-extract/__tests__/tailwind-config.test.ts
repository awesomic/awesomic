import { describe, expect, test } from "bun:test";
import { extractTailwindConfig } from "../tailwind-config.ts";
import type { ScannedFile } from "../types.ts";

function file(path: string, body: string): ScannedFile {
  return { path, body, size_bytes: body.length, category: "config" };
}

describe("extractTailwindConfig", () => {
  test("flat string values produce className → hex map", () => {
    const out = extractTailwindConfig([
      file(
        "tailwind.config.js",
        `module.exports = {
          theme: {
            colors: {
              primary: "#1a2b3c",
              accent: "#ff00aa"
            }
          }
        };`,
      ),
    ]);
    expect(out.primary).toBe("#1a2b3c");
    expect(out.accent).toBe("#ff00aa");
  });

  test("nested shade scale produces brand-500 / brand-600 entries", () => {
    const out = extractTailwindConfig([
      file(
        "tailwind.config.ts",
        `export default {
          theme: {
            colors: {
              brand: {
                500: "#abcdef",
                600: "#123456"
              }
            }
          }
        };`,
      ),
    ]);
    expect(out["brand-500"]).toBe("#abcdef");
    expect(out["brand-600"]).toBe("#123456");
  });

  test("3-digit hex normalises to 6-digit", () => {
    const out = extractTailwindConfig([
      file(`tailwind.config.js`, `module.exports = { theme: { colors: { x: "#abc" } } };`),
    ]);
    expect(out.x).toBe("#aabbcc");
  });

  test("non-hex values skipped", () => {
    const out = extractTailwindConfig([
      file("tailwind.config.js", `module.exports = { theme: { colors: { brand: "rgb(0,0,0)", x: "#abcdef" } } };`),
    ]);
    expect(out.brand).toBeUndefined();
    expect(out.x).toBe("#abcdef");
  });

  test("returns empty when no tailwind.config present", () => {
    const out = extractTailwindConfig([file("vite.config.ts", `export default { theme: { colors: { x: "#abc" } } };`)]);
    expect(out).toEqual({});
  });

  test("supports .mjs and .cjs configs", () => {
    const out = extractTailwindConfig([
      file("tailwind.config.mjs", `export default { theme: { colors: { mjs: "#aa00bb" } } };`),
      file("tailwind.config.cjs", `module.exports = { theme: { colors: { cjs: "#bb00aa" } } };`),
    ]);
    expect(out.mjs).toBe("#aa00bb");
    expect(out.cjs).toBe("#bb00aa");
  });

  test("tolerates body=null", () => {
    const out = extractTailwindConfig([{ path: "tailwind.config.js", body: null, size_bytes: 0, category: "config" }]);
    expect(out).toEqual({});
  });

  test("malformed config doesn't throw", () => {
    expect(() => {
      extractTailwindConfig([file("tailwind.config.js", `module.exports = { broken: ::: missing brackets`)]);
    }).not.toThrow();
  });
});
