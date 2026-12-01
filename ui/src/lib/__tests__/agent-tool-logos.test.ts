import { describe, expect, test } from "bun:test";
import { resolveAgentToolLogo } from "../agent-tool-logos";

describe("resolveAgentToolLogo", () => {
  test("uses known branded logos for first-party integration slugs", () => {
    expect(resolveAgentToolLogo({ slug: "slack", displayName: "Slack" })).toMatchObject({
      src: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/slack.svg",
      alt: "Slack logo",
    });
    expect(resolveAgentToolLogo({ slug: "github", displayName: "GitHub" })).toMatchObject({
      src: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/github.svg",
      alt: "GitHub logo",
    });
    expect(resolveAgentToolLogo({ slug: "figma", displayName: "Figma" })).toMatchObject({
      src: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/figma.svg",
      alt: "Figma logo",
    });
    expect(resolveAgentToolLogo({ slug: "video-studio", displayName: "Video Studio" })).toMatchObject({
      src: "/awesomic-symbol.svg",
      alt: "Video Studio logo",
    });
  });

  test("accepts safe registry metadata logo urls before deriving favicons", () => {
    expect(
      resolveAgentToolLogo({
        slug: "custom",
        displayName: "Custom App",
        sourceUrl: "https://custom.example/mcp",
        registryMetadata: { logoUrl: "https://cdn.example/custom.svg" },
      }),
    ).toMatchObject({
      src: "https://cdn.example/custom.svg",
      alt: "Custom App logo",
    });
  });

  test("derives a favicon source from a safe source url", () => {
    expect(
      resolveAgentToolLogo({
        slug: "ordinal",
        displayName: "Ordinal",
        sourceUrl: "https://app.tryordinal.com/mcp",
      }),
    ).toMatchObject({
      src: "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fapp.tryordinal.com&sz=64",
      alt: "Ordinal logo",
    });
  });

  test("falls back to initials when no safe logo source exists", () => {
    expect(
      resolveAgentToolLogo({
        slug: "templates",
        displayName: "Templates",
        sourceUrl: "file:///tmp/templates",
      }),
    ).toEqual({
      src: null,
      alt: "Templates logo",
      fallback: "T",
    });
  });
});
