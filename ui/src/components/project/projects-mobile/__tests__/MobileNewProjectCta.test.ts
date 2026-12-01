/**
 * Every phone screen shows exactly one create control: the floating "New
 * project" / "New video" button, or — on a phone held sideways (844-956px wide,
 * past `md`, but only ~400-466px tall) — a header-row button. Before, both hid
 * at `md`, and a Pro Max held sideways had no way to create a project.
 */

import { describe, expect, test } from "bun:test";
import { MOBILE_HEADER_CREATE_CLASS } from "../MobileNewProjectCta";

const SOURCE = await Bun.file(new URL("../MobileNewProjectCta.tsx", import.meta.url)).text();
const wrapperTokens = (SOURCE.match(/<div className="(fixed [^"]+)"/)?.[1] ?? "").split(/\s+/);

describe("MobileNewProjectCta", () => {
  test("hides with the phone shell, not at md", () => {
    expect(wrapperTokens).toContain("not-phone:hidden");
    expect(wrapperTokens.filter((token) => /^(?:sm|md|lg|xl):hidden$/.test(token))).toEqual([]);
  });

  test("hands a phone held sideways to the header-row button, which shows only there", () => {
    expect(wrapperTokens).toContain("phone-landscape:hidden");
    const header = MOBILE_HEADER_CREATE_CLASS.split(/\s+/);
    expect(header).toEqual(expect.arrayContaining(["hidden", "phone-landscape:inline-flex"]));
  });

  test("both pages that float the button also render the header-row one", async () => {
    // Projects draws its header-row button in `MobileProjectsHeader`; the video gallery draws its own.
    const headerOwner: Record<string, string> = {
      "ProjectsPage.tsx": "../MobileProjectsHeader.tsx",
      "VideoProjectsGallery.tsx": "../../../../pages/VideoProjectsGallery.tsx",
    };
    for (const page of ["ProjectsPage.tsx", "VideoProjectsGallery.tsx"]) {
      const src = await Bun.file(new URL(`../../../../pages/${page}`, import.meta.url)).text();
      expect(src, page).toContain("<MobileNewProjectCta");
      const header = await Bun.file(new URL(headerOwner[page] as string, import.meta.url)).text();
      expect(header, page).toContain("className={MOBILE_HEADER_CREATE_CLASS}");
    }
  });
});
