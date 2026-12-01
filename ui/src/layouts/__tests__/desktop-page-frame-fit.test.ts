import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// In the desktop app, DesktopPageFrame puts a 56px title bar above these pages and
// publishes its height as `--desktop-title-bar-height`. Only `h-app-screen` /
// `min-h-app-screen` subtract it; a page root still sized with `h-screen` stays a full
// window tall under the bar, so its bottom is clipped and unreachable.
// Reads files directly (no `@/` alias) to avoid the bun-test alias flake.

const srcDir = resolve(import.meta.dir, "../.."); // ui/src

/** Pages and layouts mounted inside `<Route element={<DesktopPageFrame />}>` in App.tsx. */
const FRAMED_FILES = [
  "layouts/SettingsLayout.tsx",
  "layouts/AdminLayout.tsx",
  "pages/AccountSettingsPage.tsx",
  "pages/TeamSettingsPage.tsx",
  "pages/CompanySettingsPage.tsx",
  "pages/AgentSettingsPage.tsx",
  "pages/KeychainSettingsPage.tsx",
  "pages/ConnectedSettingsPage.tsx",
  "pages/BillingPage.tsx",
  "pages/UsageSettingsPage.tsx",
  "pages/AgentV2Page.tsx",
  "pages/ShowcasePage.tsx",
  "pages/TrendPreviewPage.tsx",
  "pages/PublicAgentPreviewPage.tsx",
  "pages/UserProfilePage.tsx",
  "pages/QrApprovePage.tsx",
];

/** Components mounted in the frame whose height another listed file already owns. */
const COVERED_ELSEWHERE: Record<string, string> = {
  SettingsIndexPage: "defined in layouts/SettingsLayout.tsx",
  AdminUserUsagePage: "renders inside AdminLayout's own scroll container",
  AdminUserProfilePage: "renders inside AdminLayout's own scroll container",
  AdminTeamProfilePage: "renders inside AdminLayout's own scroll container",
};

/** Window-height classes that ignore the frame's title bar. `max-h-screen` on a modal is fine. */
const WINDOW_HEIGHT_CLASS = /(?<![\w-])(?:min-)?h-(?:screen|dvh|svh|lvh)(?![\w-])/g;

describe("desktop page frame fit", () => {
  test("every page inside the frame sizes itself to the window minus the title bar", () => {
    const offenders = FRAMED_FILES.flatMap((file) =>
      (readFileSync(resolve(srcDir, file), "utf8").match(WINDOW_HEIGHT_CLASS) ?? []).map(
        (cls) => `${file}: ${cls} — use h-app-screen / min-h-app-screen`,
      ),
    );
    expect(offenders).toEqual([]);
  });

  test("the list covers every route App.tsx mounts inside the frame", () => {
    const app = readFileSync(resolve(srcDir, "App.tsx"), "utf8");
    const start = app.indexOf("<Route element={<DesktopPageFrame />}>");
    expect(start).toBeGreaterThan(-1);
    // The frame block ends at the first route-group closer at the frame's own indentation.
    const indent = app.slice(app.lastIndexOf("\n", start) + 1, start);
    const end = app.indexOf(`\n${indent}</Route>`, start);
    const block = app.slice(start, end);
    const mounted = [...block.matchAll(/<([A-Z]\w*(?:Page|Layout))\b/g)].map((m) => m[1]);
    const listed = new Set(FRAMED_FILES.map((file) => file.replace(/^.*\/|\.tsx$/g, "")));
    const unlisted = [...new Set(mounted)].filter((name) => !listed.has(name) && !(name in COVERED_ELSEWHERE));
    expect(unlisted).toEqual([]);
  });
});
