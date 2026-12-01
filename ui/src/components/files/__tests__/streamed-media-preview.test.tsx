import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StreamedMediaPreview } from "../StreamedMediaPreview";

// Uploaded files reach the Files modal, which used to render audio as a document.
function uploaded(name: string, mimeType: string) {
  return { id: "file-1", name, mimeType };
}

describe("StreamedMediaPreview", () => {
  it("streams an uploaded audio file into an audio player with a download", () => {
    const html = renderToStaticMarkup(
      <StreamedMediaPreview file={uploaded("uploads/04-rising-forest.mp3", "audio/mpeg")} showChrome />,
    );
    expect(html).toContain("<audio");
    expect(html).toContain('src="/api/files/file-1/stream"');
    expect(html).toContain('type="audio/mpeg"');
    expect(html).toContain("/api/files/file-1/download");
    expect(html).not.toContain("<video");
  });

  it("streams a video file into a video player", () => {
    const html = renderToStaticMarkup(
      <StreamedMediaPreview file={uploaded("clips/render.mp4", "video/mp4")} showChrome={false} />,
    );
    expect(html).toContain("<video");
    expect(html).toContain("/api/files/file-1/stream");
    expect(html).not.toContain("<audio");
  });

  it("renders nothing for a file no player streams", () => {
    expect(
      renderToStaticMarkup(
        <StreamedMediaPreview file={uploaded("docs/brief.pdf", "application/pdf")} showChrome={false} />,
      ),
    ).toBe("");
  });
});
