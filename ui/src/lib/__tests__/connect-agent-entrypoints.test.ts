import { describe, expect, it } from "bun:test";

const root = new URL("../../", import.meta.url).pathname;

describe("connect agent entry points", () => {
  it("links the live sidebar account menu row to the connect anchor", async () => {
    const source = await Bun.file(`${root}components/project/sidebar-chrome.tsx`).text();
    expect(source).toContain('navigateFromMenu("/settings/agent#connect")');
    expect(source).toContain("Connect agents");
  });

  it("links the Explore Apps header to the connect anchor", async () => {
    const source = await Bun.file(`${root}components/explore/ExploreApps.tsx`).text();
    expect(source).toContain('to="/settings/agent#connect"');
    expect(source).toContain("Use Awesomic from VS Code, Claude or Cursor");
  });
});
