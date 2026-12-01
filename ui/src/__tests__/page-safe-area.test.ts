/**
 * Full-screen pages must pad for the display cutout themselves.
 *
 * There is no shared mobile shell: these routes render straight under
 * `ProtectedRoute`, and `AuthenticatedStudioShell` only reserves its top bar
 * when `!isMobile`. So each page's own root is the only place the inset can be
 * applied — and a device pass found headers drawn under the status bar and the
 * Dynamic Island on exactly these screens.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGES_DIR = join(import.meta.dir, "..", "pages");

/** Pages whose root is the scrolling viewport on a phone. */
const SAFE_AREA_PAGES = [
  "AccountSettingsPage.tsx",
  "AgentSettingsPage.tsx",
  // Billing's frame is checked in page-safe-area-billing.test.ts.
  "CompanySettingsPage.tsx",
  "ForumPage.tsx",
  "KeychainSettingsPage.tsx",
  "TeamSettingsPage.tsx",
  "UsageSettingsPage.tsx",
  // A public profile scrolls the document; its header carries the top inset, its main the bottom.
  "UserProfilePage.tsx",
  "VideoProjectsGallery.tsx",
  "VideoStudioPage.tsx",
] as const;

function source(page: string): string {
  return readFileSync(join(PAGES_DIR, page), "utf-8");
}

describe("page safe areas", () => {
  test.each(SAFE_AREA_PAGES)("%s pads for the top and bottom insets", (page) => {
    const src = source(page);

    expect(src).toContain("var(--app-inset-top)");
    expect(src).toContain("var(--app-inset-bottom)");
  });

  test.each(SAFE_AREA_PAGES)("%s keeps a floor under the inset, never the raw value", (page) => {
    // `pt-[var(--app-inset-top)]` alone collapses to zero padding on a device
    // with no cutout, which would delete the page's normal breathing room.
    // Every one of these uses `max(<original padding>, <inset>)`.
    const src = source(page);
    const insetPaddings = src.match(/p[tby]-\[[^\]]*--app-inset-[^\]]*\]/g) ?? [];

    expect(insetPaddings.length).toBeGreaterThan(0);
    for (const cls of insetPaddings) expect(cls).toContain("max(");
  });

  test.each(SAFE_AREA_PAGES)("%s keeps all four insets through landscape breakpoints", (page) => {
    const roots = [...source(page).matchAll(/"[^"\n]*--app-inset-top[^"\n]*"/g)].map(([classes]) => classes);

    expect(roots.length).toBeGreaterThan(0);
    for (const classes of roots) {
      expect(classes).toContain("--app-inset-left");
      expect(classes).toContain("--app-inset-right");
      expect(classes).not.toMatch(/\b(?:sm|md|lg):p(?:x|y|t|b|l|r)-(?:\d|\[var)/);
    }
  });

  test("Usage pads both its loading and loaded page roots", () => {
    const src = source("UsageSettingsPage.tsx");

    expect(src.match(/--app-inset-top/g)).toHaveLength(2);
    expect(src.match(/--app-inset-bottom/g)).toHaveLength(2);
  });

  test("Video Studio pads every standalone root and leaves embedded layouts unchanged", () => {
    const src = source("VideoStudioPage.tsx");

    // Setup, loaded editor, loading, and error states are separate full-screen
    // roots. Embedded Studio renders inside an already-bounded project pane.
    expect([...src.matchAll(/"[^"\n]*--app-inset-top[^"\n]*"/g)]).toHaveLength(4);
    expect([...src.matchAll(/"[^"\n]*--app-inset-bottom[^"\n]*"/g)]).toHaveLength(4);
    expect(
      src.match(/embedded\s*\?\s*"h-full(?: min-h-0)?(?: px-4)?"\s*:\s*"h-app-screen [^"]*--app-inset-top/g),
    ).toHaveLength(3);
  });
});
