import { describe, expect, test } from "bun:test";
import { extractSpacing } from "../spacing.ts";
import type { ScannedFile } from "../types.ts";

function file(path: string, body: string, category: ScannedFile["category"] = "styling"): ScannedFile {
  return { path, body, size_bytes: body.length, category };
}

describe("extractSpacing", () => {
  test("happy path — px values from CSS", () => {
    const out = extractSpacing([
      file(
        "a.css",
        `.a { padding: 16px; margin: 8px; }
         .b { gap: 24px; }
         .c { padding: 16px 32px; }`,
      ),
    ]);
    expect(out).toContain(8);
    expect(out).toContain(16);
    expect(out).toContain(24);
    expect(out).toContain(32);
  });

  test("rem values convert to px", () => {
    const out = extractSpacing([file("a.css", `.x { padding: 1rem; margin: 1.5rem; }`)]);
    expect(out).toContain(16);
    expect(out).toContain(24);
  });

  test("Tailwind m-/p-/gap-/space-{n} multiplies by 4", () => {
    const out = extractSpacing([file(`x.tsx`, `<div className="m-4 p-2 gap-8 space-y-6">x</div>`, "component")]);
    expect(out).toContain(16); // m-4
    expect(out).toContain(8); // p-2
    expect(out).toContain(32); // gap-8
    expect(out).toContain(24); // space-y-6
  });

  test("output sorted ascending and deduped", () => {
    const out = extractSpacing([
      file(
        "a.css",
        `.a { padding: 16px; }
         .b { padding: 16px; }
         .c { padding: 8px; }
         .d { gap: 24px; }
         .e { padding: 8px; }`,
      ),
    ]);
    expect(out).toEqual([8, 16, 24]);
  });

  test("caps at 8 entries", () => {
    const lines: string[] = [];
    for (let n = 1; n <= 20; n += 1) lines.push(`.x${n} { padding: ${n}px; }`);
    const out = extractSpacing([file("a.css", lines.join("\n"))]);
    expect(out.length).toBe(8);
  });

  test("filters absurd values (>400px)", () => {
    const out = extractSpacing([file("a.css", `.x { padding: 1000px; } .y { margin: 16px; }`)]);
    expect(out).not.toContain(1000);
    expect(out).toContain(16);
  });

  test("non-numeric values (auto, inherit) skipped", () => {
    const out = extractSpacing([file("a.css", `.x { margin: auto; padding: 16px; }`)]);
    expect(out).toEqual([16]);
  });

  test("body=null is skipped", () => {
    const out = extractSpacing([{ path: "a.css", body: null, size_bytes: 0, category: "styling" }]);
    expect(out).toEqual([]);
  });

  test("non-spacing extension is skipped", () => {
    const out = extractSpacing([file("README.md", `padding: 16px;`)]);
    expect(out).toEqual([]);
  });

  test("frequency-driven ranking — common values win when capped", () => {
    const out = extractSpacing([
      file(
        "a.css",
        `.a { margin: 16px; }
         .b { margin: 16px; }
         .c { margin: 16px; }
         .d { margin: 7px; }
         .e { margin: 9px; }
         .f { margin: 11px; }
         .g { margin: 13px; }
         .h { margin: 17px; }
         .i { margin: 19px; }
         .j { margin: 21px; }
         .k { margin: 23px; }`,
      ),
    ]);
    expect(out).toContain(16);
    expect(out.length).toBe(8);
  });
});
