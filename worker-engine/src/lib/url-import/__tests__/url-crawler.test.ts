import { describe, expect, test } from "bun:test";

import { materializeInlineSvgLogos, resolveAgainstManifest } from "../url-crawler.ts";

describe("materializeInlineSvgLogos — security boundary", () => {
  test("does NOT persist inline SVG bytes (stored same-origin SVG XSS surface)", () => {
    // Codex round-3 finding: `/api/files/:id/stream` serves files inline
    // with their MIME, so an SVG with `onload="..."` saved here would
    // execute in studio.example.test's origin. The picker still detects
    // inline SVGs (useful as a signal), but the materialiser MUST drop
    // them on the floor until a strict allowlist sanitiser or a
    // rasterise-to-PNG path lands.
    const malicious = [
      {
        outerHtml: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.cookie)"><circle r="50"/></svg>',
        source: "inline_svg" as const,
        score: 700,
        region: "header",
      },
      {
        outerHtml: '<svg><a xlink:href="javascript:alert(1)"><text>click</text></a></svg>',
        source: "inline_svg" as const,
        score: 600,
        region: "nav",
      },
      {
        outerHtml: '<svg><foreignObject><iframe src="evil"></iframe></foreignObject></svg>',
        source: "inline_svg" as const,
        score: 550,
        region: "header",
      },
    ];

    const result = materializeInlineSvgLogos(malicious, "attacker.test");
    expect(result).toEqual([]);
  });

  test("returns [] even when given benign input — invariant is no-persistence regardless of payload", () => {
    const benign = [
      {
        outerHtml: '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>',
        source: "inline_svg" as const,
        score: 700,
        region: "header",
      },
    ];
    expect(materializeInlineSvgLogos(benign, "example.com")).toEqual([]);
  });
});

describe("resolveAgainstManifest — Web App Manifest §4.1", () => {
  test("resolves relative icon src against manifest URL, not document URL", () => {
    // Repro: manifest at /static/manifest.json references `icons/512.png`.
    // Wrong: resolved against document root → /icons/512.png (404).
    // Right: resolved against manifest dir → /static/icons/512.png.
    const resolved = resolveAgainstManifest("icons/512.png", "https://example.com/static/manifest.json");
    expect(resolved).toBe("https://example.com/static/icons/512.png");
  });

  test("absolute icon src is preserved verbatim", () => {
    const resolved = resolveAgainstManifest("https://cdn.example.com/icon.png", "https://example.com/manifest.json");
    expect(resolved).toBe("https://cdn.example.com/icon.png");
  });

  test("root-relative src resolves against manifest origin", () => {
    const resolved = resolveAgainstManifest("/icons/192.png", "https://example.com/static/manifest.json");
    expect(resolved).toBe("https://example.com/icons/192.png");
  });

  test("malformed manifest URL returns null instead of throwing", () => {
    // Triggers `new URL(...)` to throw because neither src nor base parse.
    expect(resolveAgainstManifest("icon.png", "not-a-url")).toBeNull();
  });
});
