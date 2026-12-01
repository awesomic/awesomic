import { describe, expect, test } from "bun:test";
import { extractFrameworkSignals } from "../framework-signals.ts";
import type { ScannedFile } from "../types.ts";

function file(path: string, body: string, category: ScannedFile["category"] = "config"): ScannedFile {
  return { path, body, size_bytes: body.length, category };
}

describe("extractFrameworkSignals", () => {
  test("React + Tailwind from package.json + tailwind.config.js", () => {
    const out = extractFrameworkSignals([
      file(
        "package.json",
        `{
          "dependencies": {
            "react": "^18.2.0",
            "react-dom": "^18.2.0"
          },
          "devDependencies": {
            "tailwindcss": "^3.4.0",
            "vite": "^5.0.0"
          }
        }`,
      ),
      file("tailwind.config.js", `module.exports = { theme: {} };`),
    ]);
    expect(out.react).toBe(true);
    expect(out.tailwind).toBe(true);
    expect(out.vite).toBe(true);
    expect(out.next).toBe(false);
    expect(out.react_native).toBe(false);
  });

  test("react-native dep ⇒ react_native = true (and implies react)", () => {
    const out = extractFrameworkSignals([file(`package.json`, `{ "dependencies": { "react-native": "0.74.0" } }`)]);
    expect(out.react_native).toBe(true);
    expect(out.react).toBe(true);
  });

  test("expo dep detected", () => {
    const out = extractFrameworkSignals([file(`package.json`, `{ "dependencies": { "expo": "~52.0.0" } }`)]);
    expect(out.expo).toBe(true);
  });

  test("next dep detected", () => {
    const out = extractFrameworkSignals([file("package.json", `{ "dependencies": { "next": "^14.0.0" } }`)]);
    expect(out.next).toBe(true);
  });

  test("CSS modules signal from .module.css presence", () => {
    const out = extractFrameworkSignals([file("App.module.css", ".x{}", "styling")]);
    expect(out.css_modules).toBe(true);
  });

  test("styled-components dep detected", () => {
    const out = extractFrameworkSignals([
      file("package.json", `{ "dependencies": { "styled-components": "^6.0.0" } }`),
    ]);
    expect(out.styled_components).toBe(true);
  });

  test("vite.config.ts presence sets vite even without dep", () => {
    const out = extractFrameworkSignals([file("vite.config.ts", `export default {};`)]);
    expect(out.vite).toBe(true);
  });

  test("empty input ⇒ all false", () => {
    const out = extractFrameworkSignals([]);
    expect(out).toEqual({
      react: false,
      react_native: false,
      expo: false,
      next: false,
      vite: false,
      tailwind: false,
      styled_components: false,
      css_modules: false,
    });
  });

  test("malformed package.json doesn't throw", () => {
    expect(() => {
      extractFrameworkSignals([file("package.json", `{ "deps": [`)]);
    }).not.toThrow();
  });
});
