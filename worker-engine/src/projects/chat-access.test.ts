import { describe, expect, test } from "bun:test";
import { legacyTaskKindSql, requireLegacyTaskKind } from "./chat-access.ts";

describe("legacy task boundaries", () => {
  test("keeps future task kinds while excluding conversations", () => {
    expect(legacyTaskKindSql("t")).toBe("t.kind NOT IN ('dm','group_chat','thread')");
    expect(requireLegacyTaskKind({ kind: "agent" })).toBe(true);
    expect(requireLegacyTaskKind({ kind: "talent" })).toBe(true);
    for (const kind of ["dm", "group_chat", "thread"]) {
      expect(requireLegacyTaskKind({ kind })).toBe(false);
    }
    expect(requireLegacyTaskKind({ kind: "thread" }, { allowThread: true })).toBe(true);
    expect(requireLegacyTaskKind({ kind: "dm" }, { allowThread: true })).toBe(false);
  });
  test("rejects untrusted SQL aliases", () => {
    expect(() => legacyTaskKindSql("t; DROP TABLE tasks")).toThrow();
  });
});
