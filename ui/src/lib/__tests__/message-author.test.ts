import { describe, expect, test } from "bun:test";
import { authorDisplayName, isDetachedAuthor } from "../message-author";

describe("message author display", () => {
  test("narrows only the explicit detached-author marker", () => {
    const candidate: unknown = { detached: true };

    if (!isDetachedAuthor(candidate)) throw new Error("expected detached author");
    const marker: true = candidate.detached;

    expect(marker).toBe(true);
    expect(isDetachedAuthor({ detached: false })).toBe(false);
    expect(isDetachedAuthor({ name: "Teammate" })).toBe(false);
    expect(isDetachedAuthor(null)).toBe(false);
  });

  test("uses one identity-safe label for detached authors", () => {
    expect(authorDisplayName({ detached: true })).toBe("Former teammate");
    expect(authorDisplayName({ detached: true, name: "Leaked name" })).toBe("Former teammate");
    expect(authorDisplayName({ name: "  Teammate  " })).toBe("Teammate");
    expect(authorDisplayName({ name: "   " })).toBeNull();
    expect(authorDisplayName(null)).toBeNull();
  });
});
