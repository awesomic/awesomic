import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import { forgotSchema, loginSchema, registerSchema, resetSchema } from "../auth";

describe("loginSchema", () => {
  test("accepts trimmed email + non-empty password", () => {
    const result = v.safeParse(loginSchema, { email: "  user@example.com  ", password: "secret" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.output.email).toBe("user@example.com");
  });

  test("rejects malformed email", () => {
    const result = v.safeParse(loginSchema, { email: "not-an-email", password: "secret" });
    expect(result.success).toBe(false);
  });

  test("rejects empty password", () => {
    const result = v.safeParse(loginSchema, { email: "u@x.com", password: "" });
    expect(result.success).toBe(false);
  });
});

describe("registerSchema", () => {
  test("requires name, email, password ≥ 8", () => {
    const ok = v.safeParse(registerSchema, { name: "Alice", email: "a@x.com", password: "12345678" });
    expect(ok.success).toBe(true);
  });

  test("rejects short password", () => {
    const result = v.safeParse(registerSchema, { name: "Alice", email: "a@x.com", password: "short" });
    expect(result.success).toBe(false);
  });

  test("rejects empty name", () => {
    const result = v.safeParse(registerSchema, { name: "   ", email: "a@x.com", password: "12345678" });
    expect(result.success).toBe(false);
  });

  test("treats absent phone as not provided (undefined)", () => {
    const result = v.safeParse(registerSchema, { name: "Alice", email: "a@x.com", password: "12345678" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.output.phone).toBeUndefined();
  });

  test("treats blank phone as not provided", () => {
    const result = v.safeParse(registerSchema, { name: "Alice", email: "a@x.com", password: "12345678", phone: "   " });
    expect(result.success).toBe(true);
    if (result.success) expect(result.output.phone).toBe("");
  });

  test("accepts and trims a lenient phone number", () => {
    const result = v.safeParse(registerSchema, {
      name: "Alice",
      email: "a@x.com",
      password: "12345678",
      phone: "  +1 (555) 123-4567  ",
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.output.phone).toBe("+1 (555) 123-4567");
  });

  test("rejects phone with letters", () => {
    const result = v.safeParse(registerSchema, {
      name: "Alice",
      email: "a@x.com",
      password: "12345678",
      phone: "call-me",
    });
    expect(result.success).toBe(false);
  });

  test("rejects phone longer than 32 characters", () => {
    const result = v.safeParse(registerSchema, {
      name: "Alice",
      email: "a@x.com",
      password: "12345678",
      phone: "1".repeat(33),
    });
    expect(result.success).toBe(false);
  });
});

describe("forgotSchema", () => {
  test("accepts valid email", () => {
    const result = v.safeParse(forgotSchema, { email: "a@x.com" });
    expect(result.success).toBe(true);
  });

  test("rejects invalid email", () => {
    const result = v.safeParse(forgotSchema, { email: "nope" });
    expect(result.success).toBe(false);
  });
});

describe("resetSchema", () => {
  test("accepts matching passwords ≥ 8", () => {
    const result = v.safeParse(resetSchema, { password: "12345678", confirmPassword: "12345678" });
    expect(result.success).toBe(true);
  });

  test("rejects mismatched passwords", () => {
    const result = v.safeParse(resetSchema, { password: "12345678", confirmPassword: "12345679" });
    expect(result.success).toBe(false);
    if (!result.success) {
      const confirmIssue = result.issues.find((i) => i.path?.[0]?.key === "confirmPassword");
      expect(confirmIssue?.message).toBe("Passwords must match");
    }
  });

  test("rejects short password", () => {
    const result = v.safeParse(resetSchema, { password: "short", confirmPassword: "short" });
    expect(result.success).toBe(false);
  });
});
