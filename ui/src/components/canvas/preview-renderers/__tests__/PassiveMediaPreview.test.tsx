import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

mock.module("../renderer-utils", () => ({
  buildFileUrl: (sessionId: string, path: string) => `http://test/api/agent/sessions/${sessionId}/files/${path}`,
}));

const { PdfPreview } = await import("../PdfPreview");
const { VideoPreview } = await import("../VideoPreview");

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

afterEach(() => {
  (globalThis as { document?: Document }).document = undefined;
  (globalThis as { window?: Window }).window = undefined;
});

describe("passive media previews", () => {
  it("loads video bytes through the authenticated file URL", () => {
    const { root, container } = setupDom();
    act(() => root.render(<VideoPreview sessionId="session-1" path="videos/demo.mp4" />));

    expect(container.querySelector("video source")?.getAttribute("src")).toBe(
      "http://test/api/agent/sessions/session-1/files/videos/demo.mp4",
    );
    act(() => root.unmount());
  });

  it("loads PDF bytes and fallback link through the authenticated file URL", () => {
    const { root, container } = setupDom();
    act(() => root.render(<PdfPreview sessionId="session-1" path="documents/report.pdf" />));

    const expected = "http://test/api/agent/sessions/session-1/files/documents/report.pdf";
    expect(container.querySelector("object")?.getAttribute("data")).toBe(expected);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(expected);
    act(() => root.unmount());
  });
});
