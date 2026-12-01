import { describe, expect, it } from "bun:test";
import { resolveMcpLogoUrl } from "../../../lib/agent-tool-logos";

describe("resolveMcpLogoUrl", () => {
  it("prefers an icon URL and accepts HTTPS metadata", () => {
    expect(
      resolveMcpLogoUrl({
        icon_url: " https://cdn.example.test/ordinal.svg ",
        logo_url: "https://cdn.example.test/fallback.svg",
      }),
    ).toBe("https://cdn.example.test/ordinal.svg");
  });

  it("accepts API-relative logos and ignores unsafe metadata", () => {
    // Left raw: AppLogo resolves the API path once.
    expect(resolveMcpLogoUrl({ logoUrl: "/apps/logos/ordinal" })).toBe("/apps/logos/ordinal");
    expect(resolveMcpLogoUrl({ icon: "https://cdn.example.test/icon.svg" })).toBe("https://cdn.example.test/icon.svg");
    expect(resolveMcpLogoUrl({ logo_url: "javascript:alert(1)" })).toBeNull();
    expect(resolveMcpLogoUrl({ iconUrl: "http://cdn.example.test/ordinal.svg" })).toBeNull();
  });

  it("returns null so the row renders its Plug fallback when logo metadata is absent", () => {
    expect(resolveMcpLogoUrl({})).toBeNull();
  });
});
