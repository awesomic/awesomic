import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import {
  normalizeGalleryTags,
  readGalleryMetadataJsonb,
  readGalleryTagsJsonb,
  validateGalleryMetadata,
} from "./metadata.ts";

describe("gallery metadata", () => {
  test("normalizes and bounds tags", () => {
    expect(normalizeGalleryTags([" AI ", "ai", "SaaS"])).toEqual(["ai", "saas"]);
    expect(() => normalizeGalleryTags(new Array(33).fill("x"))).toThrow(ValidationError);
    expect(() => normalizeGalleryTags([42])).toThrow(ValidationError);
  });

  test("accepts bounded object metadata only", () => {
    expect(validateGalleryMetadata({ platform: "web" })).toEqual({ platform: "web" });
    expect(validateGalleryMetadata(null)).toBeNull();
    expect(() => validateGalleryMetadata([])).toThrow(ValidationError);
    expect(() => validateGalleryMetadata({ value: "x".repeat(8192) })).toThrow(ValidationError);
  });

  test("measures metadata the way the jsonb CHECK will see it, never smaller", () => {
    // 7201 compact bytes, but jsonb text adds a space after each `:` and `,` (8800).
    const manyKeys = Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`k${String(i).padStart(3, "0")}`, 1]));
    expect(Buffer.byteLength(JSON.stringify(manyKeys))).toBeLessThanOrEqual(8192);
    expect(() => validateGalleryMetadata(manyKeys)).toThrow(ValidationError);

    // jsonb prints 1e300 as 301 digits; 30 of them are ~9000 characters.
    const huge = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}`, 1e300]));
    expect(() => validateGalleryMetadata(huge)).toThrow(ValidationError);

    // Cyrillic is two UTF-8 bytes per character, so 4096 letters no longer fit.
    expect(validateGalleryMetadata({ description: "я".repeat(4000) })).toBeTruthy();
    expect(() => validateGalleryMetadata({ description: "я".repeat(4096) })).toThrow(ValidationError);
  });

  test("normalizes object and string JSONB projections at the read boundary", () => {
    expect(readGalleryTagsJsonb(["saas", 42, "launch"])).toEqual(["saas", "launch"]);
    expect(readGalleryTagsJsonb('["saas",42,"launch"]')).toEqual(["saas", "launch"]);
    expect(readGalleryTagsJsonb("not-json")).toEqual([]);

    expect(readGalleryMetadataJsonb({ platform: "web" })).toEqual({ platform: "web" });
    expect(readGalleryMetadataJsonb('{"platform":"web"}')).toEqual({ platform: "web" });
    expect(readGalleryMetadataJsonb("[]")).toBeNull();
    expect(readGalleryMetadataJsonb("not-json")).toBeNull();
  });
});
