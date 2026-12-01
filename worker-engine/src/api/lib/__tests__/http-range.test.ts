import { describe, expect, test } from "bun:test";
import { parseByteRange } from "../http-range.ts";

/**
 * The regression this file exists for: a `<video>` element locating the `moov`
 * atom of a non-faststart MP4 asks for the LAST N bytes (`bytes=-N`). Every
 * media route rejected that with 416, so provider-generated clips (only the
 * ffmpeg export path writes `+faststart`) reported a duration of 0:00 and
 * refused to play, with no error anywhere.
 */
describe("parseByteRange", () => {
  const SIZE = 4_438_041;

  describe("suffix ranges (the media-seek form)", () => {
    test("returns the last N bytes", () => {
      expect(parseByteRange("bytes=-1024", SIZE)).toEqual({ start: SIZE - 1024, end: SIZE - 1 });
    });

    test("a suffix longer than the entity clamps to the whole entity", () => {
      expect(parseByteRange("bytes=-5000", 256)).toEqual({ start: 0, end: 255 });
    });

    test("a zero-length suffix is unsatisfiable", () => {
      expect(parseByteRange("bytes=-0", SIZE)).toBeNull();
    });
  });

  describe("explicit ranges", () => {
    test("parses first-and-last positions", () => {
      expect(parseByteRange("bytes=0-9", 256)).toEqual({ start: 0, end: 9 });
    });

    test("an absent last position runs to the end of the entity", () => {
      expect(parseByteRange("bytes=0-", 256)).toEqual({ start: 0, end: 255 });
      expect(parseByteRange("bytes=100-", 256)).toEqual({ start: 100, end: 255 });
    });

    test("a last position past the end clamps instead of failing", () => {
      // RFC 7233 §2.1: a last-byte-pos >= the entity length means "the
      // remainder". Answering 416 here refused a satisfiable request.
      expect(parseByteRange("bytes=0-999999", 256)).toEqual({ start: 0, end: 255 });
    });

    test("a first position at or past the end is unsatisfiable", () => {
      expect(parseByteRange("bytes=999-1200", 16)).toBeNull();
      expect(parseByteRange("bytes=256-", 256)).toBeNull();
    });

    test("an inverted range is unsatisfiable", () => {
      expect(parseByteRange("bytes=5-3", 256)).toBeNull();
    });
  });

  describe("malformed and unsupported input", () => {
    test("rejects a non-numeric or empty spec", () => {
      for (const header of ["bytes=abc", "bytes=", "bytes=-", "items=0-9", ""]) {
        expect(parseByteRange(header, 256)).toBeNull();
      }
    });

    test("rejects trailing text after the first spec", () => {
      for (const header of ["bytes=0-9garbage", "bytes=0-9 x", "bytes=-4;q", "bytes=0-x"]) {
        expect(parseByteRange(header, 256)).toBeNull();
      }
    });

    test("rejects a non-positive or non-integer size", () => {
      for (const size of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(parseByteRange("bytes=0-9", size)).toBeNull();
      }
    });

    test("tolerates whitespace around the spec but not inside it", () => {
      expect(parseByteRange(" bytes = 0-9 ", 256)).toEqual({ start: 0, end: 9 });
      expect(parseByteRange("bytes=0-1 ,5-6", 256)).toEqual({ start: 0, end: 1 });
      expect(parseByteRange("bytes=0 - 9", 256)).toBeNull();
    });

    test("a long run of whitespace is rejected in linear time", () => {
      // A pattern with `\s*` on both sides of an optional digit group took
      // ~130 ms on 16k spaces, per request, on routes anonymous visitors reach.
      const spaces = " ".repeat(200_000);
      const startedAt = performance.now();
      for (const header of [`bytes=${spaces}x`, `bytes=0-${spaces}x`, `bytes=-${spaces}x`]) {
        expect(parseByteRange(header, 256)).toBeNull();
      }
      expect(performance.now() - startedAt).toBeLessThan(100);
    });

    test("serves the first spec of a multi-range request", () => {
      // These routes answer with a single 206, never multipart/byteranges.
      // Taking the first spec is what they already did; pinned so the choice
      // stays deliberate rather than an artifact of the regex.
      expect(parseByteRange("bytes=0-1,5-6", 256)).toEqual({ start: 0, end: 1 });
    });
  });
});
