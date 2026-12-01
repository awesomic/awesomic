import { describe, expect, test } from "bun:test";
import { PASSWORD_TIMING_EQUALIZER_HASH, parseSignupPhone, resolveBcryptCost, SIGNUP_PHONE_MAX } from "../helpers.ts";

describe("parseSignupPhone", () => {
  test('an absent (undefined) value means "not provided"', () => {
    expect(parseSignupPhone(undefined)).toEqual({ ok: true, phone: null });
  });

  test('an explicit null means "not provided"', () => {
    expect(parseSignupPhone(null)).toEqual({ ok: true, phone: null });
  });

  test("an empty or whitespace-only string means not provided", () => {
    expect(parseSignupPhone("")).toEqual({ ok: true, phone: null });
    expect(parseSignupPhone("   ")).toEqual({ ok: true, phone: null });
  });

  test("a present non-string value is rejected, not dropped to null", () => {
    // The legitimate client omits the field or sends a string; a number,
    // object, array, or boolean is malformed input the client schema rejects.
    for (const bad of [5551234567, { n: "1" }, ["1"], true] as const) {
      expect(parseSignupPhone(bad)).toEqual({ ok: false });
    }
  });

  test("a valid phone is trimmed and returned verbatim", () => {
    expect(parseSignupPhone("  +1 (415) 555-0100  ")).toEqual({ ok: true, phone: "+1 (415) 555-0100" });
  });

  test("a value longer than SIGNUP_PHONE_MAX is rejected", () => {
    expect(parseSignupPhone("1".repeat(SIGNUP_PHONE_MAX))).toEqual({ ok: true, phone: "1".repeat(SIGNUP_PHONE_MAX) });
    expect(parseSignupPhone("1".repeat(SIGNUP_PHONE_MAX + 1))).toEqual({ ok: false });
  });

  test("a value with disallowed characters is rejected", () => {
    for (const bad of ["555-CALL-NOW", "+1 555 abc", "call me", "<script>"]) {
      expect(parseSignupPhone(bad)).toEqual({ ok: false });
    }
  });

  test("the allowed charset (digits, space, and + - ( )) is accepted", () => {
    expect(parseSignupPhone("+55 (11) 98765-4321")).toEqual({ ok: true, phone: "+55 (11) 98765-4321" });
  });
});

describe("PASSWORD_TIMING_EQUALIZER_HASH", () => {
  test("its bcrypt cost equals the production password cost (no failed-login timing oracle)", async () => {
    // The failed-login and OAuth-only branches verify this hash so a failed
    // attempt burns the same wall-clock time as verifying a real password. If
    // its cost drifts below the production cost, response timing would let a
    // caller distinguish OAuth-only / absent accounts from password accounts.
    // Compare against the cost production actually uses, via the same resolver
    // the module runs (NODE_ENV=production ignores any test-speed override).
    const productionCost = resolveBcryptCost({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    const embeddedCost = Number.parseInt(PASSWORD_TIMING_EQUALIZER_HASH.split("$")[2] ?? "", 10);
    expect(embeddedCost).toBe(productionCost);
    // And it must genuinely verify, so the equalizer really runs bcrypt.
    expect(await Bun.password.verify("dummy", PASSWORD_TIMING_EQUALIZER_HASH)).toBe(true);
  });
});
