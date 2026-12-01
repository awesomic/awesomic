import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { SkillCoverStage, SkillCoverThumb, skillCoverPreview, skillFallbackArt } = await import("../skill-cover-media");

const SKILL_ID = "33333333-3333-4333-8333-333333333333";
const STILL = `/skills/${SKILL_ID}/cover/77777777-7777-4777-8777-777777777777.webp`;
const CLIP = `/skills/${SKILL_ID}/cover/88888888-8888-4888-8888-888888888888.mp4`;
const POSTER = `/skills/${SKILL_ID}/cover/99999999-9999-4999-8999-999999999999.webp`;

const thumb = (kind: "skill" | "prompt", coverUrl: string | null, coverPosterUrl: string | null) =>
  renderToStaticMarkup(<SkillCoverThumb kind={kind} preview={skillCoverPreview({ coverUrl, coverPosterUrl })} />);
const stage = (coverUrl: string | null, coverPosterUrl: string | null) =>
  renderToStaticMarkup(
    <SkillCoverStage ownerId={SKILL_ID} title="Launch QA" preview={skillCoverPreview({ coverUrl, coverPosterUrl })} />,
  );

describe("SkillCoverThumb", () => {
  test("shows an image cover, or a clip's poster and never the clip itself", () => {
    expect(thumb("skill", STILL, null)).toContain(`src="/api${STILL}"`);
    // The clip kind is read from the path's extension in any letter case.
    const clip = thumb("prompt", CLIP.toUpperCase(), POSTER);
    expect(clip).toContain(`src="/api${POSTER}"`);
    expect(clip).not.toContain(".MP4");
  });

  test("falls back to the kind icon with no cover, a clip without its poster, or a foreign URL", () => {
    expect(thumb("skill", null, null)).toContain("lucide-book-open");
    const pending = thumb("prompt", CLIP, null);
    expect(pending).toContain("lucide-message-square-text");
    expect(pending).not.toContain("<img");
    const foreign = renderToStaticMarkup(
      <SkillCoverThumb kind="skill" preview={{ kind: "image", url: "https://evil.example/x.png", poster: null }} />,
    );
    expect(foreign).not.toContain("<img");
  });
});

describe("skillFallbackArt", () => {
  test("is stable for a slug and varies across slugs", () => {
    const first = skillFallbackArt("brand-kit");
    expect(skillFallbackArt("brand-kit")).toEqual(first);
    const slugs = ["brand-kit", "launch-qa", "seo-audit", "pitch-deck", "copy-polish", "data-viz"];
    expect(new Set(slugs.map((slug) => skillFallbackArt(slug).tone)).size).toBeGreaterThan(1);
  });

  test("a cover-less thumb with a slug renders the generated art, the same markup every time", () => {
    const render = () =>
      renderToStaticMarkup(
        <SkillCoverThumb
          kind="skill"
          slug="brand-kit"
          preview={skillCoverPreview({ coverUrl: null, coverPosterUrl: null })}
        />,
      );
    const markup = render();
    expect(markup).toContain("skill-fallback-art");
    expect(markup).toContain(skillFallbackArt("brand-kit").tone);
    expect(markup).toContain("text-muted-foreground");
    expect(markup).not.toMatch(
      /(?:sky|indigo|emerald|teal|amber|orange|rose|fuchsia|violet|purple|lime|green|cyan|blue|pink)-/,
    );
    expect(markup).not.toContain("text-white");
    expect(render()).toBe(markup);
  });
});

describe("SkillCoverStage", () => {
  test("renders nothing without a cover, and an image cover without a video element", () => {
    expect(stage(null, null)).toBe("");
    const image = stage(STILL, null);
    expect(image).toContain(`src="/api${STILL}"`);
    expect(image).not.toContain("<video");
  });

  test("renders a clip as a muted lazy video over its poster", () => {
    const html = stage(CLIP, POSTER);
    expect(html).toContain("<video");
    expect(html).toContain('preload="none"');
    expect(html).toContain(`poster="/api${POSTER}"`);
    // The playback hook attaches the clip source only once the stage is on screen.
    expect(html).not.toContain(`src="/api${CLIP}"`);
  });
});
