import { describe, expect, test } from "bun:test";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { parseProjectRuntimeTarget } from "../project-runtime-target.ts";

describe("project runtime target", () => {
  test("accepts only the closed target set", () => {
    expect(parseProjectRuntimeTarget("vercel")).toBe("vercel");
    expect(parseProjectRuntimeTarget(RUNTIME_PROVIDER_CLOUD_RUNNER)).toBe(RUNTIME_PROVIDER_CLOUD_RUNNER);
  });

  test("rejects unknown database values instead of defaulting", () => {
    for (const value of ["digitalocean", "host", "", null, 1]) {
      expect(() => parseProjectRuntimeTarget(value)).toThrow("Invalid project runtime target");
    }
  });
});
