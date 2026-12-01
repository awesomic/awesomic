import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HoverPreviewVideo } from "../HoverPreviewVideo";

// Regression guard for the reported bug: generated node clips must NOT autoplay
// on the canvas (many nodes looping at once is noisy, and an autoplaying clip
// can leak audio because React does not reliably apply the JSX `muted` attribute
// before playback starts). The clip must stay paused until pointer hover.
it("renders a paused preview with no autoplay attribute", () => {
  const html = renderToStaticMarkup(<HoverPreviewVideo src="/clip.mp4" className="aspect-video" />);
  expect(html.toLowerCase()).not.toContain("autoplay");
});

it("keeps the loop / inline / metadata-preload attributes and passes through src + className", () => {
  const html = renderToStaticMarkup(<HoverPreviewVideo src="/clip.mp4" className="aspect-video" />);
  expect(html).toContain('src="/clip.mp4"');
  expect(html).toContain('preload="metadata"');
  expect(html).toContain("aspect-video");
  expect(html.toLowerCase()).toContain("loop");
  expect(html.toLowerCase()).toContain("playsinline");
});
