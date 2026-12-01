import { describe, expect, test } from "bun:test";
import { leavesSurfaceToFallback, mobileHistoryNavOptions } from "../mobile-history";

describe("mobile history", () => {
  // §105: the chat panel used to open with a pushed entry and close with
  // another, so the back arrow bounced between chat and panel forever.
  test("a phone replaces the entry, desktop keeps pushing", () => {
    expect(mobileHistoryNavOptions(true)).toEqual({ replace: true });
    expect(mobileHistoryNavOptions(false)).toEqual({ replace: false });
  });

  test("a surface with nothing behind it leaves to its fallback", () => {
    expect(leavesSurfaceToFallback({ locationKey: "default", historyIndex: 0 })).toBe(true);
    // A replace mints a fresh location key, so the index is the signal that
    // survives — this is the row the cold deep link depends on.
    expect(leavesSurfaceToFallback({ locationKey: "b7x2q1", historyIndex: 0 })).toBe(true);
    // Unreadable index falls back too: walking the user out of the app is worse
    // than one extra step home.
    expect(leavesSurfaceToFallback({ locationKey: "b7x2q1", historyIndex: undefined })).toBe(true);
    expect(leavesSurfaceToFallback({ locationKey: "b7x2q1", historyIndex: 2 })).toBe(false);
  });
});
