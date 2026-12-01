import { describe, expect, it } from "bun:test";
import { assertUploadWithinLimit, MAX_UPLOAD_BYTES, UploadOverLimitError } from "../upload-limits";

function fakeFile(size: number, name = "brand-book.fig"): File {
  return { size, name } as unknown as File;
}

describe("assertUploadWithinLimit", () => {
  it("ceiling is 2 GiB", () => {
    expect(MAX_UPLOAD_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });

  it("allows a file at exactly the ceiling", () => {
    expect(() => assertUploadWithinLimit(fakeFile(MAX_UPLOAD_BYTES))).not.toThrow();
  });

  it("allows a 253 MB file (the reported case)", () => {
    expect(() => assertUploadWithinLimit(fakeFile(253 * 1024 * 1024))).not.toThrow();
  });

  it("rejects a file one byte over the ceiling with a clear message", () => {
    expect(() => assertUploadWithinLimit(fakeFile(MAX_UPLOAD_BYTES + 1))).toThrow(/too large.*2 GB/);
  });

  it("names the offending file", () => {
    expect(() => assertUploadWithinLimit(fakeFile(MAX_UPLOAD_BYTES + 1, "huge.fig"))).toThrow(/huge\.fig/);
  });

  it("refuses with a typed error that keeps the sentence the user reads", () => {
    let caught: unknown;
    try {
      assertUploadWithinLimit(fakeFile(MAX_UPLOAD_BYTES + 1, "huge.fig"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UploadOverLimitError);
    expect((caught as Error).message).toBe('"huge.fig" is too large. The maximum upload size is 2 GB.');
  });
});
