import { describe, expect, test } from "bun:test";
import { extractLayoutHints } from "../layout-hints.ts";
import type { ScannedFile } from "../types.ts";

function file(path: string, body: string, category: ScannedFile["category"] = "styling"): ScannedFile {
  return { path, body, size_bytes: body.length, category };
}

describe("extractLayoutHints", () => {
  test("happy path — narrow max-width with no responsive classes ⇒ mobile-bound", () => {
    const out = extractLayoutHints([file("a.css", `.app { max-width: 414px; margin: 0 auto; }`)]);
    expect(out.max_widths_px).toEqual([414]);
    expect(out.is_mobile_bound).toBe(true);
  });

  test("max-width with desktop breakpoint ⇒ NOT mobile-bound", () => {
    const out = extractLayoutHints([
      file(
        "a.css",
        `.app { max-width: 414px; }
         @media (min-width: 1024px) { .app { max-width: 1280px; } }`,
      ),
    ]);
    expect(out.is_mobile_bound).toBe(false);
    expect(out.breakpoints_px).toContain(1024);
  });

  test("Tailwind responsive classes ⇒ NOT mobile-bound", () => {
    const out = extractLayoutHints([
      file("a.css", `.app { max-width: 480px; }`),
      file("App.tsx", `<div className="grid md:grid-cols-2 lg:grid-cols-3">x</div>`, "component"),
    ]);
    expect(out.is_mobile_bound).toBe(false);
    expect(out.has_responsive_classes).toBe(true);
  });

  test("phone-frame className detected", () => {
    const out = extractLayoutHints([file("App.tsx", `<div className="phone-frame">x</div>`, "component")]);
    expect(out.has_phone_frame_class).toBe(true);
  });

  test("device-frame variant detected", () => {
    const out = extractLayoutHints([file("a.css", `.device_frame { width: 375px; }`)]);
    expect(out.has_phone_frame_class).toBe(true);
  });

  test("no max-width ⇒ NOT mobile-bound", () => {
    const out = extractLayoutHints([file("a.css", `.btn { padding: 16px; }`)]);
    expect(out.is_mobile_bound).toBe(false);
    expect(out.max_widths_px).toEqual([]);
  });

  test("multiple max-widths sorted ascending", () => {
    const out = extractLayoutHints([
      file(
        "a.css",
        `.a { max-width: 1280px; }
         .b { max-width: 414px; }
         .c { max-width: 768px; }`,
      ),
    ]);
    expect(out.max_widths_px).toEqual([414, 768, 1280]);
  });

  test("invalid max-width values skipped (>4000px)", () => {
    const out = extractLayoutHints([file("a.css", `.x { max-width: 99999px; } .y { max-width: 480px; }`)]);
    expect(out.max_widths_px).toEqual([480]);
  });

  test("body=null ignored", () => {
    const out = extractLayoutHints([{ path: "a.css", body: null, size_bytes: 0, category: "styling" }]);
    expect(out.max_widths_px).toEqual([]);
    expect(out.is_mobile_bound).toBe(false);
  });

  test("breakpoints in ascending order, deduped", () => {
    const out = extractLayoutHints([
      file(
        "a.css",
        `@media (min-width: 768px) { }
         @media (min-width: 1024px) { }
         @media (min-width: 768px) { }`,
      ),
    ]);
    expect(out.breakpoints_px).toEqual([768, 1024]);
  });
});
