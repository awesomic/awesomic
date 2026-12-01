import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { sectionForPath } from "./section-for-path";

/**
 * Nothing the old navigation could reach may fall out of the new one: every page route in App.tsx belongs
 * to a rail section, or is on this list of pages that deliberately keep whichever section was open (public
 * pages, auth and sign-up flows, full-window pages outside the studio shell).
 */
const NEUTRAL = new Set([
  "/",
  "*",
  "/link",
  "/pricing",
  "/download",
  "/downloads",
  "/waitlist",
  "/install",
  "/apps/connected",
  "/connected-account",
  "/oauth/authorize",
  "/account-deletion/status",
  "/delete-account",
  "/verify-email",
  "/confirm-email",
  "/verify-access",
  "/invite/:token",
  "/join/:joinCode",
  "/agent-v2/:taskId",
  "/showcase/:itemId",
  "/trends/:itemId/preview",
  "/share/agent/:sessionId/preview",
  "/u/:userId",
  "/playground/preview-comments",
  "/design/runtime-servers",
  // A short link that resolves to the client's task, so it keeps whichever section was open.
  "/marketplace/tasks/:hash",
  // Redirect-only: they send the visitor to /recents.
  "/forum/*",
  "/feedback",
]);

describe("every route has a place in the two-level navigation", () => {
  test("page routes in App.tsx map to a section or are listed as neutral", async () => {
    const source = await Bun.file(resolve(import.meta.dir, "../../App.tsx")).text();
    const paths = [...source.matchAll(/path="(\/[^"]*|\*)"/g)].map((match) => match[1] as string);
    expect(paths.length).toBeGreaterThan(20);
    const unplaced = paths
      .filter((path) => !NEUTRAL.has(path))
      // Route params stand in for a real id; wildcards for a real child.
      .filter((path) => sectionForPath(path.replace(/\/:[^/]+/g, "/x").replace(/\/\*$/, "")) === null);
    // Constants such as LOGIN_PATH are not string literals, so only literal routes are checked here.
    expect(unplaced).toEqual([]);
  });
});
