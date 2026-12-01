import { describe, expect, test } from "bun:test";
import type { ScannedFile } from "../types.ts";
import { extractTypography } from "../typography.ts";

function file(path: string, body: string, category: ScannedFile["category"] = "styling"): ScannedFile {
  return { path, body, size_bytes: body.length, category };
}

describe("extractTypography", () => {
  test("happy path — font-family, font-size, font-weight from CSS", () => {
    const files = [
      file(
        "src/styles.css",
        `body { font-family: "Inter", sans-serif; font-size: 16px; }
         h1 { font-size: 2.5rem; font-weight: 700; }
         h2 { font-size: 1.5rem; font-weight: bold; }`,
      ),
    ];
    const out = extractTypography(files);
    expect(out.families[0]?.family).toBe("Inter");
    expect(out.scale_px).toContain(16);
    expect(out.scale_px).toContain(40); // 2.5 rem * 16
    expect(out.scale_px).toContain(24); // 1.5 rem * 16
    expect(out.weights).toContain(700);
  });

  test("named weights map to numbers", () => {
    const out = extractTypography([
      file(
        "a.css",
        `.x { font-weight: bold; }
         .y { font-weight: light; }
         .z { font-weight: semibold; }`,
      ),
    ]);
    expect(out.weights).toEqual([300, 600, 700]);
  });

  test("Tailwind text-{size} resolves to scale", () => {
    const out = extractTypography([file(`x.tsx`, `<h1 className="text-3xl font-bold">Hi</h1>`, "component")]);
    expect(out.scale_px).toContain(30);
    expect(out.weights).toContain(700);
  });

  test("rem and em values convert to px", () => {
    const out = extractTypography([file("a.css", `.x { font-size: 1rem; } .y { font-size: 1.25em; }`)]);
    expect(out.scale_px).toContain(16);
    expect(out.scale_px).toContain(20);
  });

  test("ranks families by usage_count desc", () => {
    const out = extractTypography([
      file(
        "a.css",
        `body { font-family: "Inter"; }
         h1 { font-family: "Playfair"; }
         h2 { font-family: "Inter"; }
         p { font-family: "Inter"; }`,
      ),
    ]);
    expect(out.families[0]?.family).toBe("Inter");
    expect(out.families[0]?.usage_count).toBe(3);
    expect(out.families[1]?.family).toBe("Playfair");
  });

  test("caps families at 4", () => {
    const lines = ["a", "b", "c", "d", "e", "f"].map((f) => `.${f} { font-family: "${f}"; }`).join("\n");
    const out = extractTypography([file("a.css", lines)]);
    expect(out.families.length).toBe(4);
  });

  test("skips var(...) and inherit values", () => {
    const out = extractTypography([
      file("a.css", `.x { font-family: var(--brand-font); } .y { font-family: inherit; }`),
    ]);
    expect(out.families).toEqual([]);
  });

  test("scale and weights are deduped + sorted ascending", () => {
    const out = extractTypography([
      file(
        "a.css",
        `.a { font-size: 24px; font-weight: 700; }
         .b { font-size: 16px; font-weight: 400; }
         .c { font-size: 24px; font-weight: 400; }`,
      ),
    ]);
    expect(out.scale_px).toEqual([16, 24]);
    expect(out.weights).toEqual([400, 700]);
  });

  test("unreasonable sizes filtered (>200px or <=0)", () => {
    const out = extractTypography([
      file("a.css", `.x { font-size: 300px; } .y { font-size: 16px; } .z { font-size: 0px; }`),
    ]);
    expect(out.scale_px).toEqual([16]);
  });

  test("body=null is skipped", () => {
    const files: ScannedFile[] = [{ path: "a.css", body: null, size_bytes: 0, category: "styling" }];
    const out = extractTypography(files);
    expect(out).toEqual({ families: [], scale_px: [], weights: [] });
  });

  test("non-typo extension is skipped", () => {
    const out = extractTypography([file("README.md", `font-family: "Inter";`)]);
    expect(out.families).toEqual([]);
  });
});
