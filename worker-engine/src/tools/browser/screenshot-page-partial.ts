import { PageRealmDeadlineError } from "./page-realm-deadline.ts";

/**
 * What `screenshot_page` returns when the full-page capture cannot finish.
 *
 * WHY: the capture takes its only image after the riskiest steps — the
 * lazy-load scroll pass, the height measurement, and a full-page screenshot.
 * When the page stops answering in one of them, the host deadline terminates
 * the renderer (it must: a wedged renderer holds the shared browser), and
 * nothing can be read from it afterwards — a screenshot or `page.content()` on
 * a wedged page simply hangs. So the agent got a bare error and lost a page
 * that had rendered fine on load. The capture now takes a viewport screenshot
 * before those steps; when one of them fails in one of the two bounded ways
 * below, that first viewport is returned with this note instead of the error.
 *
 * Only these two failures are admitted, by name. Each means "the page is too
 * slow or stuck to finish the full capture", which the first viewport honestly
 * answers. Anything else (navigation errors, a crashed browser, confinement)
 * keeps failing as before.
 */
export function partialCaptureNote(error: unknown): string | null {
  const firstScreen =
    "Partial capture: this is the first screen as it rendered on load, taken before the lazy-load scroll.";
  const missing = "content below the first screen and lazy-loaded images may be missing.";
  if (error instanceof PageRealmDeadlineError) {
    return (
      `${firstScreen} The page stopped answering during the ${error.operation} and was terminated after ` +
      `${error.deadlineMs}ms, so ${missing} A script on the page is likely blocking the main thread ` +
      "(a busy loop, a scroll handler, or a very heavy WebGL or canvas frame)."
    );
  }
  // Playwright's own timeout class; matched by name as elsewhere in the worker,
  // because other test files replace `playwright-core` with a module mock. The
  // page may still be answering here (the network never went quiet, or a large
  // software-rendered screenshot was slow), so the note names the step only.
  if (error instanceof Error && error.name === "TimeoutError") {
    const step = error.message.split("\n")[0];
    return `${firstScreen} The full-page capture timed out (${step}), so ${missing}`;
  }
  return null;
}
