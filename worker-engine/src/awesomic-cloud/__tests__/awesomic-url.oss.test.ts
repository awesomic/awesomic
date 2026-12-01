import { describe, expect, test } from "bun:test";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { resolveAwesomicUrl } from "../awesomic-url.ts";

describe("AWESOMIC_URL", () => {
  test("unset or blank falls back to this edition's default", () => {
    expect(resolveAwesomicUrl(undefined)).toBe(instanceDefaults.awesomicUrl);
    expect(resolveAwesomicUrl("  ")).toBe(instanceDefaults.awesomicUrl);
  });

  test("a set value wins and is reduced to its origin", () => {
    expect(resolveAwesomicUrl("https://awesomic.example.test/")).toBe("https://awesomic.example.test");
    expect(resolveAwesomicUrl("http://awesomic.localhost:5173")).toBe("http://awesomic.localhost:5173");
  });

  test.each([
    "studio.awesomic.example",
    "ftp://awesomic.example.test",
    "https://awesomic.example.test/api",
  ])("refuses %s", (value) => {
    expect(() => resolveAwesomicUrl(value)).toThrow("AWESOMIC_URL");
  });
});
