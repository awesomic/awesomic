import { describe, expect, test } from "bun:test";
import { freezeThumbnailHtml, withBase } from "../preview-html-transforms";

describe("withBase", () => {
  test("injects a base tag inside an existing head", () => {
    const out = withBase("<html><head><title>t</title></head><body></body></html>", "https://x.test/s/f");
    expect(out).toContain('<head><base href="https://x.test/s/f">');
  });

  test("prepends a base tag when there is no head", () => {
    const out = withBase("<div>hi</div>", "https://x.test/s/f");
    expect(out.startsWith('<base href="https://x.test/s/f">')).toBe(true);
  });

  test("escapes the href attribute", () => {
    const out = withBase("<head></head>", 'https://x.test/s/f?a="b"&c=<d>');
    expect(out).toContain("&quot;");
    expect(out).toContain("&amp;");
    expect(out).not.toContain('href="https://x.test/s/f?a="b"');
  });
});

describe("freezeThumbnailHtml", () => {
  test("strips autoplay attributes so muted videos do not play in thumbnails", () => {
    const out = freezeThumbnailHtml('<head></head><body><video autoplay muted loop src="v.mp4"></video></body>');
    expect(out).not.toContain("autoplay");
    expect(out).toContain("<video");
    expect(out).toContain("muted");
  });

  test("strips autoplay with quoted and bare values", () => {
    expect(freezeThumbnailHtml('<video autoplay="autoplay">')).not.toContain("autoplay");
    expect(freezeThumbnailHtml("<video autoplay >")).not.toContain("autoplay");
  });

  test("injects the motion-freeze style into the head", () => {
    const out = freezeThumbnailHtml("<html><head></head><body></body></html>");
    expect(out).toContain("animation-play-state:paused!important");
    expect(out).toContain("transition:none!important");
    expect(out.indexOf("<head>")).toBeLessThan(out.indexOf("animation-play-state"));
  });

  test("prepends the freeze style when there is no head", () => {
    const out = freezeThumbnailHtml("<div>slide</div>");
    expect(out.startsWith("<style>")).toBe(true);
    expect(out).toContain("<div>slide</div>");
  });
});

describe("freezeThumbnailHtml — entrance animations", () => {
  // A slide that fades in from `opacity: 0` is the common authored pattern.
  // Cancelling its animation outright leaves the element frozen at the initial
  // frame — permanently invisible — which renders the thumbnail blank white.
  test("holds animated elements at their final frame instead of their first", () => {
    const out = freezeThumbnailHtml("<head></head><body><div class='slide'>hi</div></body>");
    expect(out).toContain("animation-fill-mode:forwards");
    expect(out).toContain("animation-play-state:paused");
    expect(out).not.toContain("animation:none");
  });

  test("still neutralizes transitions so no motion runs in a thumbnail", () => {
    expect(freezeThumbnailHtml("<head></head><body></body>")).toContain("transition:none");
  });
});
