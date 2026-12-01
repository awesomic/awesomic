import { describe, expect, test } from "bun:test";
import { describeFreezeRejection } from "../freeze-rejection-copy";

const base = { referencedFrom: "index.html" };

describe("describeFreezeRejection", () => {
  test("names the offending reference and the fix, never the raw code", () => {
    const text = describeFreezeRejection({ ...base, code: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE", ref: "/favicon.ico" });
    expect(text).toContain('"/favicon.ico"');
    expect(text).toContain("without the leading");
    expect(text).not.toContain("GALLERY_PREFLIGHT");
  });

  test("names the characters a published file name cannot carry, and no longer asks for lowercase", () => {
    const text = describeFreezeRejection({
      ...base,
      code: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
      ref: "logo?.svg",
    });
    expect(text).toContain('"logo?.svg"');
    expect(text).toContain('? # % & : * < > " |');
    expect(text).not.toContain("lowercase");
    expect(text).not.toContain("capitals");
  });

  test("explains two files that differ only by capital letters", () => {
    const text = describeFreezeRejection({ ...base, code: "GALLERY_PREFLIGHT_CASE_COLLISION", ref: "Hero.png" });
    expect(text).toContain('"Hero.png"');
    expect(text).toContain("only by capital letters");
  });

  test("says a file type a showcase can't carry, never that an existing file is missing", () => {
    const text = describeFreezeRejection({ ...base, code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", ref: "data.json" });
    expect(text).toContain('"data.json"');
    expect(text).toContain("file type a showcase can't carry");
    expect(text).not.toContain("isn't in your project");
  });

  test("explains a file: reference", () => {
    const text = describeFreezeRejection({
      ...base,
      code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
      ref: "file:///a.png",
      scheme: "file",
    });
    expect(text).toContain("your own computer (file:)");
  });

  test("falls back to a readable sentence for a code it does not know", () => {
    expect(describeFreezeRejection({ ...base, code: "SOMETHING_NEW", ref: "x.png" })).toBe(
      '"x.png" can\'t be included in a showcase.',
    );
  });
});
