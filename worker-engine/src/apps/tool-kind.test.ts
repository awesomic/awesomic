import { describe, expect, test } from "bun:test";
import { classifyAppTool } from "./tool-kind.ts";

describe("app tool classification", () => {
  const cases: Array<[string, readonly string[] | null | undefined, "read" | "write"]> = [
    ["read-only hint alone", ["readOnlyHint"], "read"],
    ["read-only hint among unrelated tags", ["important", "readOnlyHint", "idempotentHint"], "read"],
    ["read-only plus create", ["readOnlyHint", "createHint"], "write"],
    ["read-only plus update", ["readOnlyHint", "updateHint"], "write"],
    ["read-only plus destructive", ["destructiveHint", "readOnlyHint"], "write"],
    ["create only", ["createHint"], "write"],
    ["destructive only", ["destructiveHint"], "write"],
    ["no hints", ["important"], "write"],
    ["empty tags", [], "write"],
    ["missing tags", undefined, "write"],
    ["null tags", null, "write"],
    ["hint spelled differently", ["readonlyhint"], "write"],
  ];
  for (const [name, tags, kind] of cases) {
    test(`${name} → ${kind}`, () => expect(classifyAppTool(tags)).toBe(kind));
  }
});
