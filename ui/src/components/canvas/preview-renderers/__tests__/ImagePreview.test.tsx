import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

mock.module("@/hooks/use-preview-refresh-key", () => ({
  usePreviewRefreshKey: () => 7,
}));
mock.module("@/lib/blob-to-data-url", () => ({
  blobToDataUrl: async (blob: Blob, mimeType = blob.type || "application/octet-stream") =>
    `data:${mimeType};base64,${Buffer.from(await blob.text()).toString("base64")}`,
}));
mock.module("../renderer-utils", () => ({
  buildFileUrl: (sessionId: string, path: string, cacheBust?: number) =>
    `http://test/api/agent/sessions/${sessionId}/files/${path}${cacheBust ? `?k=${cacheBust}` : ""}`,
}));

const { ImagePreview } = await import("../ImagePreview");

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
  globalThis.btoa = (input: string) => Buffer.from(input, "binary").toString("base64");
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

afterEach(() => {
  (globalThis as { fetch?: typeof fetch }).fetch = undefined;
});

describe("ImagePreview", () => {
  it("loads raster images through the authenticated file URL", () => {
    const { root, container } = setupDom();
    act(() => root.render(<ImagePreview sessionId="session-1" path="images/hero.png" />));

    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "http://test/api/agent/sessions/session-1/files/images/hero.png?k=7",
    );
    act(() => root.unmount());
  });

  it("fetches SVG bytes through the authenticated URL and renders a non-executing data URL", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="8"/></svg>']));
    }) as typeof fetch;

    await act(async () => {
      root.render(<ImagePreview sessionId="session-1" path="images/ramp-dashboard.svg" />);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchCalls).toEqual(["http://test/api/agent/sessions/session-1/files/images/ramp-dashboard.svg?k=7"]);
    expect(container.querySelector("img")?.getAttribute("src")).toStartWith("data:image/svg+xml;base64,");
    expect(container.textContent).not.toContain("<svg");
    act(() => root.unmount());
  });
});
