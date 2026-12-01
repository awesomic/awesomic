import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { WorkspaceImagePreviewCard } = await import("../WorkspaceImagePreviewCard");
const { chatImagePlaceholderVariants, chatImageVariants } = await import("../chat-image");

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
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
  return { root: createRoot(container), container, window: window as unknown as Window };
}

const PLACEHOLDER = '[role="status"][aria-label="Loading image"]';

describe("WorkspaceImagePreviewCard", () => {
  test("holds a visible spinner placeholder from the first request until the image decodes", async () => {
    const originalFetch = globalThis.fetch;
    let resolveProbe: ((response: Response) => void) | undefined;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        resolveProbe = resolve;
      });
    const { root, container, window } = setupDom();
    try {
      act(() => root.render(<WorkspaceImagePreviewCard sessionId="session-1" path="src/assets/hero.png" />));
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      expect(container.querySelector(PLACEHOLDER)?.getAttribute("class")).toContain(
        chatImagePlaceholderVariants({ layout: "single" }),
      );
      expect(container.querySelector(".animate-spin")).not.toBeNull();
      expect(image.getAttribute("class")).toContain("opacity-0");
      expect(image.getAttribute("aria-hidden")).toBe("true");

      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
      });
      expect(container.querySelector(PLACEHOLDER)).not.toBeNull();

      await act(async () => {
        resolveProbe?.(new Response("x", { status: 206 }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(image.getAttribute("src")).toContain("image_publication_retry=1");
      expect(container.querySelector(PLACEHOLDER)).not.toBeNull();

      await act(async () => image.dispatchEvent(new window.Event("load", { bubbles: true })));
      expect(image.getAttribute("class")).toBe(chatImageVariants({ layout: "single" }));
      expect(image.getAttribute("aria-hidden")).toBeNull();
      expect(container.querySelector(PLACEHOLDER)).toBeNull();
      expect(container.querySelector(".animate-spin")).toBeNull();
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  // The real ImagePreviewLightbox dialog runs in its own process in the per-file UI sweep.
  test("enables the full-screen trigger only once the image is readable", async () => {
    const { root, container, window } = setupDom();
    try {
      act(() =>
        root.render(<WorkspaceImagePreviewCard sessionId="session-1" path="src/assets/hero.png" alt="Hero shot" />),
      );
      const image = container.querySelector("img");
      const trigger = container.querySelector("button");
      if (!image || !trigger) throw new Error("missing image trigger");
      expect(image.getAttribute("alt")).toBe("Hero shot");
      expect(trigger.getAttribute("aria-label")).toBe("Open Hero shot full screen");
      expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");

      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(trigger.getAttribute("aria-disabled")).toBe("true");
      expect(trigger.getAttribute("tabindex")).toBe("-1");

      await act(async () => image.dispatchEvent(new window.Event("load", { bubbles: true })));
      expect(trigger.getAttribute("aria-disabled")).toBe("false");
      expect(trigger.getAttribute("tabindex")).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  test("names a bare path reference after its file", () => {
    const { root, container } = setupDom();
    try {
      act(() => root.render(<WorkspaceImagePreviewCard sessionId="session-1" path="src/assets/hero.png" />));
      expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Open hero.png full screen");
      expect(container.querySelector("img")?.getAttribute("alt")).toBe("");
    } finally {
      act(() => root.unmount());
    }
  });
});
