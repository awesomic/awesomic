import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("../../shared/image-viewer-modal", () => ({
  ImageViewerModal: ({
    items,
    index = 0,
  }: {
    items: ReadonlyArray<{ url: string; downloadUrl?: string; openInNewTabUrl?: string }>;
    index?: number;
  }) => {
    const item = items[index];
    return (
      <div role="dialog" data-preview-url={item?.url}>
        <a href={item?.downloadUrl} download>
          Download
        </a>
        <a href={item?.openInNewTabUrl} target="_blank" rel="noopener noreferrer">
          Open in browser
        </a>
      </div>
    );
  },
}));

afterAll(() => mock.restore());

const { UserMessageContent } = await import("../UserMessageContent");

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    CustomEvent: window.CustomEvent,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    getComputedStyle: window.getComputedStyle?.bind(window) ?? (() => ({})),
    requestAnimationFrame: (callback: FrameRequestCallback) => callback(0),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

describe("UserMessageContent image lightbox", () => {
  test("opens a raster attachment using its stream URL", async () => {
    const { root, container, window } = setupDom();
    try {
      await act(async () => {
        root.render(
          <UserMessageContent
            text="Review this"
            skills={[]}
            attachments={[{ type: "image", fileId: "image-1", name: "mockup.png", mimeType: "image/png" }]}
          />,
        );
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open mockup.png preview"]');
      if (!trigger) throw new Error("missing preview trigger");
      expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");

      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));

      expect(trigger.querySelector("img")?.getAttribute("src")).toContain("/api/files/image-1/stream");
      expect(container.querySelector('[role="dialog"]')?.getAttribute("data-preview-url")).toBe(
        "/api/files/image-1/stream",
      );
      expect(container.querySelector<HTMLAnchorElement>("a[download]")?.getAttribute("href")).toBe(
        "/api/files/image-1/download",
      );
      expect(container.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.getAttribute("href")).toBe(
        "/api/files/image-1/stream",
      );
    } finally {
      act(() => root.unmount());
    }
  });

  test("uses the non-executing SVG data URL for both thumbnail and lightbox", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("<svg><rect /></svg>", { status: 200 });
    const { root, container, window } = setupDom();
    try {
      await act(async () => {
        root.render(
          <UserMessageContent
            text=""
            skills={[]}
            attachments={[{ type: "image", fileId: "svg-1", name: "diagram.svg", mimeType: "image/svg+xml" }]}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open diagram.svg preview"]');
      if (!trigger) throw new Error("missing SVG preview trigger");
      const thumbnailSrc = trigger.querySelector("img")?.getAttribute("src");
      expect(thumbnailSrc).toStartWith("data:image/svg+xml;base64,");
      expect(thumbnailSrc).not.toContain("/api/files/svg-1/stream");

      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));

      expect(container.querySelector('[role="dialog"]')?.getAttribute("data-preview-url")).toBe(thumbnailSrc);
      expect(
        Array.from(document.querySelectorAll("img"), (image) => image.getAttribute("src")).every((src) =>
          src?.startsWith("data:image/svg+xml;base64,"),
        ),
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("leaves non-image attachments as file links", () => {
    const html = renderToString(
      <UserMessageContent
        text="Read this"
        skills={[]}
        attachments={[{ type: "file", fileId: "file-1", name: "notes.pdf", mimeType: "application/pdf" }]}
      />,
    );

    expect(html).toContain('href="/api/files/file-1/stream"');
    expect(html).toContain("notes.pdf");
    expect(html).not.toContain('aria-haspopup="dialog"');
    expect(html).not.toContain("Download");
  });
});
