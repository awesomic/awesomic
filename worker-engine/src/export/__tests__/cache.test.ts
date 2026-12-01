/**
 * Tests for cache.ts boundary helpers (decodeBigint).
 *
 * The DB driver returns BIGINT as a string (preserving precision past 2^53);
 * we normalize via Number.parseInt at the cache boundary so consumers see
 * `number | null`. Drift here would cause Valibot-validation failures on the
 * frontend (size_bytes: "27524307" rejected by `v.number()`).
 */

import { describe, expect, it } from "bun:test";
import { decodeBigint } from "../cache.ts";

describe("decodeBigint", () => {
  it("returns null for null / undefined", () => {
    expect(decodeBigint(null)).toBeNull();
    expect(decodeBigint(undefined)).toBeNull();
  });

  it("passes a finite number through unchanged", () => {
    expect(decodeBigint(0)).toBe(0);
    expect(decodeBigint(42)).toBe(42);
    expect(decodeBigint(27_524_307)).toBe(27_524_307);
  });

  it("rejects non-finite numbers (NaN / Infinity)", () => {
    expect(decodeBigint(Number.NaN)).toBeNull();
    expect(decodeBigint(Number.POSITIVE_INFINITY)).toBeNull();
    expect(decodeBigint(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it("parses a numeric string (the canonical PG BIGINT shape)", () => {
    expect(decodeBigint("0")).toBe(0);
    expect(decodeBigint("27524307")).toBe(27_524_307);
    expect(decodeBigint("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("returns null for a non-numeric string", () => {
    expect(decodeBigint("abc")).toBeNull();
    expect(decodeBigint("")).toBeNull();
  });

  it("returns null for unexpected types (boolean, object, array)", () => {
    expect(decodeBigint(true)).toBeNull();
    expect(decodeBigint({ value: 5 })).toBeNull();
    expect(decodeBigint([1, 2, 3])).toBeNull();
  });
});
