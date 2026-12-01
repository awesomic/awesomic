import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FileWriteCard } from "../FileWriteCard";

describe("FileWriteCard", () => {
  it("shows a known size and leaves an unknown one out instead of printing 0 B", () => {
    const card = (size: number) =>
      renderToStaticMarkup(
        <FileWriteCard
          sessionId="session-1"
          path="site/index.html"
          size={size}
          mimeType="text/html"
          deleted={false}
          onClick={() => {}}
        />,
      );

    expect(card(2048)).toContain(">page · 2.0 KB<");
    expect(card(0)).toContain(">page<");
    expect(card(0)).not.toContain("0 B");
  });

  it("renders a direct download affordance for non-previewable ZIP writes", () => {
    const html = renderToStaticMarkup(
      <FileWriteCard
        sessionId="session-1"
        path="deliverables/final.zip"
        size={2048}
        mimeType="application/zip"
        deleted={false}
        onClick={() => {
          throw new Error("zip should not route to preview");
        }}
      />,
    );

    expect(html).toContain('href="http://localhost/api/agent/sessions/session-1/files/deliverables/final.zip/download');
    expect(html).toContain("Download");
  });

  it("renders video writes as an inline playable preview with actions", () => {
    const html = renderToStaticMarkup(
      <FileWriteCard
        sessionId="session-1"
        path="videos/render.mp4"
        size={4096}
        mimeType="video/mp4"
        deleted={false}
        onClick={() => {}}
      />,
    );

    expect(html).toContain("<video");
    expect(html).toContain('aria-label="Preview videos/render.mp4"');
    expect(html).toContain("/api/agent/sessions/session-1/files/videos/render.mp4");
    expect(html).toContain("/api/agent/sessions/session-1/files/videos/render.mp4/download");
    expect(html).toContain("Preview");
    expect(html).toContain("Download");
  });
});
