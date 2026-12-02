import { describe, expect, it } from "bun:test";
import { accountLabel, displayEmail, isPlaceholderEmail, personLabel } from "./display-email";

describe("displayEmail", () => {
  it("shows a real address, trimmed", () => {
    expect(displayEmail("anna@example.com")).toBe("anna@example.com");
    expect(displayEmail("  max@example.com ")).toBe("max@example.com");
  });

  it("hides the setup-link placeholder on the reserved .invalid TLD, in any case", () => {
    expect(displayEmail("owner@3f6c1d2e-0000-4000-8000-000000000000.invalid")).toBeNull();
    expect(displayEmail("Owner@ABC.INVALID")).toBeNull();
    expect(isPlaceholderEmail("owner@abc.invalid")).toBe(true);
  });

  it("hides any address the server flags as a placeholder", () => {
    expect(displayEmail("anna@example.com", true)).toBeNull();
    expect(displayEmail("anna@example.com", false)).toBe("anna@example.com");
  });

  it("returns null for nothing to show", () => {
    expect(displayEmail("")).toBeNull();
    expect(displayEmail(null)).toBeNull();
    expect(displayEmail(undefined)).toBeNull();
  });

  it("does not hide lookalikes that are real domains", () => {
    expect(isPlaceholderEmail("someone@invalid.com")).toBe(false);
    expect(isPlaceholderEmail("invalid@example.com")).toBe(false);
    expect(isPlaceholderEmail("@x.invalid")).toBe(false);
  });
});

describe("personLabel", () => {
  it("prefers the name, then a real email, then the fallback", () => {
    expect(personLabel({ name: "Anna", email: "anna@example.com" })).toBe("Anna");
    expect(personLabel({ name: " ", email: "anna@example.com" })).toBe("anna@example.com");
    expect(personLabel({ name: null, email: "owner@x.invalid" })).toBe("Owner");
    expect(personLabel({ name: null, email: "owner@x.invalid" }, "Teammate")).toBe("Teammate");
  });
});

describe("accountLabel", () => {
  it("names the signed-in account by its real email, else by name", () => {
    expect(accountLabel({ name: "Anna", email: "anna@example.com" })).toBe("anna@example.com");
    expect(accountLabel({ name: "Owner", email: "owner@x.invalid", emailPlaceholder: true })).toBe("Owner");
  });
});
