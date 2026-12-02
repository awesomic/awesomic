import { describe, expect, test } from "bun:test";
import { isPlaceholderEmail, placeholderOwnerEmail } from "../placeholder-email.ts";

describe("placeholder email", () => {
  test("the setup-link owner's address is unique per instance and on the reserved .invalid TLD", () => {
    const email = placeholderOwnerEmail("0B7C3A52-5D0E-4F0E-9C1A-0D6F8E2B4A11");
    expect(email).toBe("owner@0b7c3a52-5d0e-4f0e-9c1a-0d6f8e2b4a11.invalid");
    expect(isPlaceholderEmail(email)).toBe(true);
  });

  test("matches any .invalid domain, in any case, and nothing else", () => {
    expect(isPlaceholderEmail(" Someone@Studio.INVALID ")).toBe(true);
    expect(isPlaceholderEmail("owner@example.com")).toBe(false);
    expect(isPlaceholderEmail("owner.invalid@example.com")).toBe(false);
    expect(isPlaceholderEmail("owner@invalid.example.com")).toBe(false);
    expect(isPlaceholderEmail("@x.invalid")).toBe(false);
    expect(isPlaceholderEmail("")).toBe(false);
    expect(isPlaceholderEmail(undefined)).toBe(false);
  });
});
