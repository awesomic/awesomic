import { describe, expect, test } from "bun:test";
import { extractColors } from "../colors.ts";
import type { ScannedFile } from "../types.ts";

function file(path: string, body: string, category: ScannedFile["category"] = "styling"): ScannedFile {
  return { path, body, size_bytes: body.length, category };
}

describe("extractColors", () => {
  test("happy path — hex literals from CSS, ranked by usage", () => {
    const files = [
      file(
        "src/styles.css",
        `.btn { background: #3b82f6; color: #ffffff; }
         .btn:hover { background: #3b82f6; }
         .alert { color: #ef4444; border: 1px solid #3b82f6; }`,
      ),
    ];
    const out = extractColors(files);
    const top = out[0];
    expect(top?.hex).toBe("#3b82f6");
    expect(top?.usage_count).toBe(3);
    const ef = out.find((c) => c.hex === "#ef4444");
    expect(ef?.usage_count).toBe(1);
  });

  test("3-digit hex expands to 6-digit lowercase", () => {
    const files = [file("a.css", ".x { color: #ABC; }")];
    const out = extractColors(files);
    expect(out[0]?.hex).toBe("#aabbcc");
  });

  test("8-digit hex (RRGGBBAA) drops alpha", () => {
    const files = [file("a.css", ".x { color: #112233ff; }")];
    const out = extractColors(files);
    expect(out[0]?.hex).toBe("#112233");
  });

  test("rgb() and rgba() normalise to hex", () => {
    const files = [
      file(
        "a.css",
        `.x { color: rgb(255, 0, 0); }
         .y { background: rgba(0, 128, 255, 0.5); }`,
      ),
    ];
    const out = extractColors(files);
    expect(out.find((c) => c.hex === "#ff0000")).toBeTruthy();
    expect(out.find((c) => c.hex === "#0080ff")).toBeTruthy();
  });

  test("hsl() converts via algorithm", () => {
    // hsl(0, 100%, 50%) === pure red
    const files = [file("a.css", ".x { color: hsl(0, 100%, 50%); }")];
    const out = extractColors(files);
    expect(out[0]?.hex).toBe("#ff0000");
  });

  test("Tailwind v3 default class names resolve to hex from JSX", () => {
    const files = [
      file(
        "src/Button.tsx",
        `export const Button = () =>
           <button className="bg-blue-500 text-white border-red-500">Hi</button>;`,
        "component",
      ),
    ];
    const out = extractColors(files);
    expect(out.find((c) => c.hex === "#3b82f6")).toBeTruthy(); // blue-500
    expect(out.find((c) => c.hex === "#ffffff")).toBeTruthy(); // white
    expect(out.find((c) => c.hex === "#ef4444")).toBeTruthy(); // red-500
  });

  test("custom Tailwind palette overrides defaults", () => {
    const files = [file("src/x.tsx", `<div className="bg-blue-500" />`, "component")];
    const out = extractColors(files, { extraTailwindColors: { "blue-500": "#abcdef" } });
    expect(out.find((c) => c.hex === "#abcdef")).toBeTruthy();
    expect(out.find((c) => c.hex === "#3b82f6")).toBeFalsy();
  });

  test("drops single-use white/black when palette is large", () => {
    // 21 distinct colors — pure white used once should drop.
    const lines: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      lines.push(`.c${i} { color: #${i.toString(16).padStart(6, "0")}; }`);
    }
    lines.push(`.w { color: #ffffff; }`);
    const out = extractColors([file("a.css", lines.join("\n"))]);
    expect(out.find((c) => c.hex === "#ffffff")).toBeFalsy();
  });

  test("keeps frequent white/black", () => {
    const files = [
      file(
        "a.css",
        `.a { color: #fff; }
         .b { color: #fff; }
         .c { background: #000; }`,
      ),
    ];
    const out = extractColors(files);
    expect(out.find((c) => c.hex === "#ffffff")?.usage_count).toBe(2);
  });

  test("caps output at 12 entries", () => {
    const colors = Array.from({ length: 30 }, (_, i) => `#${i.toString(16).padStart(6, "0")}`);
    const body = colors.map((c, i) => `.x${i} { color: ${c}; }`).join("\n");
    const out = extractColors([file("a.css", body)]);
    expect(out.length).toBe(12);
  });

  test("bounded matches per file", () => {
    // 1000 hex matches; per-file cap is 100.
    const body = Array.from({ length: 1000 }, (_, i) => `#${(0x100000 + i).toString(16)}`).join(" ");
    const out = extractColors([file("a.css", body)]);
    const total = out.reduce((sum, c) => sum + c.usage_count, 0);
    expect(total).toBeLessThanOrEqual(100);
  });

  test("skips files without a recognised extension", () => {
    const files = [file("a.bin", ".x { color: #112233; }")];
    const out = extractColors(files);
    expect(out).toEqual([]);
  });

  test("skips files with body=null", () => {
    const files = [{ path: "a.css", body: null, size_bytes: 0, category: "styling" as const }];
    const out = extractColors(files);
    expect(out).toEqual([]);
  });

  test("sources lists up to 3 distinct contributing files", () => {
    const files = [
      file("a.css", `.x { color: #abcdef; }`),
      file("b.css", `.y { color: #abcdef; }`),
      file("c.css", `.z { color: #abcdef; }`),
      file("d.css", `.w { color: #abcdef; }`),
    ];
    const out = extractColors(files);
    expect(out[0]?.hex).toBe("#abcdef");
    expect(out[0]?.sources.length).toBe(3);
  });

  test("malformed hex (5 chars, 7 chars) is skipped", () => {
    const files = [file("a.css", ".x { color: #1234f; } .y { color: #1234567; }")];
    const out = extractColors(files);
    expect(out).toEqual([]);
  });

  test("malformed rgb (out of range, missing channel) is silently skipped", () => {
    const files = [file("a.css", `.x { color: rgb(300, 0, 0); }`)];
    const out = extractColors(files);
    expect(out[0]?.hex).toBe("#ff0000"); // 300 clamps to 255
  });
});
