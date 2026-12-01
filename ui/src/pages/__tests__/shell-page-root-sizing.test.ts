import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";

/**
 * The studio shell (AuthenticatedStudioShell) renders a fixed 3.5rem header
 * plus an in-flow spacer above <Outlet/>, inside a 100dvh flex column. A page
 * root sized only `h-app-screen` therefore starts 3.5rem down but stays a full
 * viewport tall, pushing its bottom — the chat composer, its padding, and the
 * preview notice — below the visible screen. Pairing `min-h-0 flex-1` with
 * `h-app-screen` lets the same root fill exactly the remaining shell space
 * while standalone mounts (whose parent is not a flex column) keep the
 * viewport height.
 *
 * Regression for the "composer sits at the very bottom edge" production bug:
 * these page roots dock a composer at their bottom edge and must shrink to
 * the shell's remaining space.
 */
const PAGES_WITH_DOCKED_COMPOSERS = ["AgentV2Page.tsx", "ProjectCanvasPage.tsx", "InboxPage.tsx", "HumanTaskPage.tsx"];

describe("shell page root sizing", () => {
  for (const page of PAGES_WITH_DOCKED_COMPOSERS) {
    it(`${page} pairs h-app-screen with min-h-0 flex-1 on its page root`, async () => {
      const source = await Bun.file(resolve(import.meta.dir, "..", page)).text();
      const rootClassLines = source
        .split("\n")
        .filter((line) => line.includes("className") && line.includes("h-app-screen"));
      expect(rootClassLines.length).toBeGreaterThan(0);
      for (const line of rootClassLines) {
        expect(line).toContain("h-app-screen min-h-0 flex-1");
      }
    });
  }
});
