import { describe, expect, it } from "bun:test";
import type { FileWriteEntry } from "../../stores/chat-session-store";
import { nextWriteSeq, shouldBumpForSettle } from "../use-preview-refresh-key";

function entry(seq: number, deletedAt: string | null = null): FileWriteEntry {
  return { path: "index.html", size: 0, mimeType: "text/html", deletedAt, seq };
}

describe("nextWriteSeq", () => {
  it("returns the seq when a live write advances past the last seen seq", () => {
    expect(nextWriteSeq(entry(5), 3)).toBe(5);
  });

  it("returns null when there is no write for this path", () => {
    expect(nextWriteSeq(undefined, 0)).toBeNull();
  });

  it("returns null for a stale or duplicate write (seq not strictly newer)", () => {
    expect(nextWriteSeq(entry(3), 3)).toBeNull();
    expect(nextWriteSeq(entry(2), 3)).toBeNull();
  });

  it("returns null for a deletion so a removed file does not trigger a refetch", () => {
    expect(nextWriteSeq(entry(9, "2026-06-18T00:00:00Z"), 3)).toBeNull();
  });
});

describe("shouldBumpForSettle", () => {
  it("bumps when the run settles past the mount baseline", () => {
    expect(shouldBumpForSettle(8, 0)).toBe(true);
  });

  it("does not bump when the settle seq is unchanged (already-settled on open)", () => {
    expect(shouldBumpForSettle(8, 8)).toBe(false);
  });

  it("does not bump on a stale settle seq below the baseline", () => {
    expect(shouldBumpForSettle(4, 8)).toBe(false);
  });
});
