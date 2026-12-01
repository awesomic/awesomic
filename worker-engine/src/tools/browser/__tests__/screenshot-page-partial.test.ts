import { describe, expect, test } from "bun:test";
import { LAZY_LOAD_SCROLL_OPERATION } from "../lazy-load-scroll.ts";
import { PageRealmDeadlineError } from "../page-realm-deadline.ts";
import { partialCaptureNote } from "../screenshot-page-partial.ts";

describe("screenshot_page partial capture note", () => {
  test("a page terminated by its host deadline gets a note naming the step and what may be missing", () => {
    const note = partialCaptureNote(new PageRealmDeadlineError(LAZY_LOAD_SCROLL_OPERATION, 25_000));
    expect(note).toContain("Partial capture: this is the first screen as it rendered on load");
    expect(note).toContain("during the lazy-load scroll pass and was terminated after 25000ms");
    expect(note).toContain("lazy-loaded images may be missing");
    expect(note).toContain("blocking the main thread");
  });

  test("a Playwright timeout in the full-page capture gets a note quoting only its first line", () => {
    const timeout = Object.assign(
      new Error("page.screenshot: Timeout 30000ms exceeded.\nCall log:\n  - taking page screenshot"),
      {
        name: "TimeoutError",
      },
    );
    const note = partialCaptureNote(timeout);
    expect(note).toContain("The full-page capture timed out (page.screenshot: Timeout 30000ms exceeded.)");
    expect(note).not.toContain("Call log");
    // The page may still be answering, so the note does not guess a main-thread block.
    expect(note).not.toContain("blocking the main thread");
  });

  test("any other failure is not turned into a partial result", () => {
    expect(partialCaptureNote(new Error("net::ERR_CONNECTION_REFUSED"))).toBeNull();
    expect(partialCaptureNote(Object.assign(new Error("closed"), { name: "TargetClosedError" }))).toBeNull();
    expect(partialCaptureNote("TimeoutError")).toBeNull();
    expect(partialCaptureNote(null)).toBeNull();
  });
});
