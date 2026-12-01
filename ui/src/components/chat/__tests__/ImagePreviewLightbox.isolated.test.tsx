import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// Runs in its own process in the per-file UI sweep: Radix picks a real useLayoutEffect only when
// a document exists at import time, so the real lightbox must be imported after this file installs
// a DOM — something a shared test process cannot promise.
function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    NodeFilter: { SHOW_ELEMENT: 1 },
    CustomEvent: window.CustomEvent,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle?.bind(window) ?? (() => ({})),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

setupDom();
const { GeneratedImageCard } = await import("../GeneratedImageCard");
const { ImageGalleryProvider, ImageGalleryRow, useGalleryRows } = await import("../../shared/image-gallery");
const { registerPublicationObjectUrl } = await import("../../shared/publication-object-urls");
const { ImageVariantsCard } = await import("../ImageVariantsCard");
const { WorkspaceImagePreviewCard } = await import("../WorkspaceImagePreviewCard");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

/** Reads the real lightbox's visible state: spinner, failure message, or the image itself. */
function lightboxState(): "loading" | "failed" | "ready" | null {
  const dialog = document.querySelector('[role="dialog"]');
  if (!dialog) return null;
  if (dialog.querySelector('[role="status"]')) return "loading";
  if (dialog.querySelector('[role="alert"]')) return "failed";
  return dialog.querySelector("img") ? "ready" : null;
}

function lightboxLink(label: string): Element | undefined {
  return Array.from(document.querySelectorAll('[role="dialog"] a')).find((link) => link.textContent === label);
}

async function failThenProbeReady(image: Element, window: Window): Promise<void> {
  await act(async () => {
    image.dispatchEvent(new window.Event("error", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("image preview lightbox", () => {
  test("an open generated-image lightbox spins, then shows the cache-busted image with its file actions", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x", { status: 206 });
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/hero.png", image_id: "img-1" }} />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open hero.png preview"]');
      const image = trigger?.querySelector("img");
      if (!trigger || !image) throw new Error("missing preview image");

      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(lightboxState()).toBe("loading");
      expect(lightboxLink("Open in browser")).toBeUndefined();
      expect(lightboxLink("Download")).toBeUndefined();

      await failThenProbeReady(image, window);
      expect(lightboxState()).toBe("loading");
      const retriedImage = trigger.querySelector("img");
      expect(retriedImage?.getAttribute("src")).toContain("image_publication_retry=1");

      await act(async () => retriedImage?.dispatchEvent(new window.Event("load", { bubbles: true })));
      expect(lightboxState()).toBe("ready");
      expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toContain("image_publication_retry=1");
      // "Open in browser" opens the file route, never the viewer source.
      expect(lightboxLink("Open in browser")?.getAttribute("href")).toBe(
        `http://localhost/api/agent/sessions/${SESSION_ID}/files/images/hero.png`,
      );
      expect(lightboxLink("Download")).toBeDefined();
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("an image embedded in a reply opens the viewer on its cache-busted URL once readable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x", { status: 206 });
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<WorkspaceImagePreviewCard sessionId={SESSION_ID} path="images/hero.png" alt="Hero shot" />),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open Hero shot full screen"]');
      const image = trigger?.querySelector("img");
      if (!trigger || !image) throw new Error("missing embedded image");

      // Unreadable bytes keep the viewer shut.
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(lightboxState()).toBeNull();

      await failThenProbeReady(image, window);
      const retriedImage = trigger.querySelector("img");
      await act(async () => retriedImage?.dispatchEvent(new window.Event("load", { bubbles: true })));
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));

      expect(lightboxState()).toBe("ready");
      expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toContain("image_publication_retry=1");
      expect(document.querySelector('[role="dialog"] img')?.getAttribute("alt")).toBe("Hero shot");
      // "Open in browser" opens the file route, never the viewer source.
      expect(lightboxLink("Open in browser")?.getAttribute("href")).toBe(
        `http://localhost/api/agent/sessions/${SESSION_ID}/files/images/hero.png`,
      );
      expect(lightboxLink("Download")?.getAttribute("href")).toContain("/files/images/hero.png/download");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("an open generated-image lightbox shows a failure when the retried image cannot decode", async () => {
    const originalFetch = globalThis.fetch;
    // The probe answers; the bytes cannot be read at all.
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("nope", { status: 403 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/hero.png", image_id: "img-1" }} />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open hero.png preview"]');
      const image = trigger?.querySelector("img");
      if (!trigger || !image) throw new Error("missing preview image");

      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      await failThenProbeReady(image, window);
      expect(lightboxState()).toBe("loading");
      const retriedImage = trigger.querySelector("img");
      await act(async () => retriedImage?.dispatchEvent(new window.Event("error", { bubbles: true })));

      expect(lightboxState()).toBe("failed");
      expect(lightboxLink("Open in browser")).toBeUndefined();
      expect(container.textContent).toContain("Open generated image file");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("an image recovered through the authenticated path keeps its bytes after its card is gone", async () => {
    const originalFetch = globalThis.fetch;
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      originalRevoke(url);
    };
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      // The native read is denied; the authenticated read is not.
      if (headers.get("authorization"))
        return new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } });
      return new Response("nope", { status: 401 });
    };
    const { root, container, window } = setupDom();
    function Rows({ showCard, keepRow }: { showCard: boolean; keepRow: boolean }) {
      const row = useGalleryRows(keepRow ? ["first", "second"] : ["second"]);
      return (
        <>
          {showCard && (
            <ImageGalleryRow value={row("first")}>
              <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/hero.png", image_id: "img-1" }} />
            </ImageGalleryRow>
          )}
          <ImageGalleryRow value={row("second")}>
            <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/other.png", image_id: "img-2" }} />
          </ImageGalleryRow>
        </>
      );
    }
    try {
      // The authenticated path needs the bearer token the app holds.
      const store = new Map<string, string>([["somic_auth_token", "dev-token"]]);
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => store.set(key, value),
        },
      });
      await act(async () =>
        root.render(
          <ImageGalleryProvider>
            <Rows showCard keepRow />
          </ImageGalleryProvider>,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open hero.png preview"]');
      const image = trigger?.querySelector("img");
      if (!trigger || !image) throw new Error("missing preview image");

      // The native read fails; the publication falls back to the authenticated
      // path and renders the bytes it fetched.
      for (let round = 0; round < 3; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      const recovered = trigger.querySelector("img");
      const blob = recovered?.getAttribute("src") ?? "";
      expect(blob.startsWith("blob:")).toBe(true);

      // The recovered bytes decode.
      await act(async () => recovered?.dispatchEvent(new window.Event("load", { bubbles: true })));
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));

      // The viewer shows the recovered bytes, but the action that opens the
      // image in another tab never navigates to a same-origin `blob:`: it
      // opens the file route, whose sandbox headers apply there.
      expect(lightboxLink("Open in browser")?.getAttribute("href")).toBe(
        `http://localhost/api/agent/sessions/${SESSION_ID}/files/images/hero.png`,
      );

      // The card's row scrolled out of the window: the card is gone, and the
      // gallery keeps the image it listed.
      await act(async () =>
        root.render(
          <ImageGalleryProvider>
            <Rows showCard={false} keepRow />
          </ImageGalleryProvider>,
        ),
      );

      expect(revoked).not.toContain(blob);
      const next = document.querySelector<HTMLButtonElement>('button[aria-label="Next image"]');
      if (!next || next.disabled) throw new Error("missing next image");
      await act(async () => next.click());
      const previous = document.querySelector<HTMLButtonElement>('button[aria-label="Previous image"]');
      if (!previous || previous.disabled) throw new Error("missing previous image");
      await act(async () => previous.click());
      expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(blob);
      await act(async () =>
        root.render(
          <ImageGalleryProvider>
            <Rows showCard={false} keepRow={false} />
          </ImageGalleryProvider>,
        ),
      );
      expect(revoked.filter((url) => url === blob)).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      URL.revokeObjectURL = originalRevoke;
      globalThis.fetch = originalFetch;
    }
  });

  test("pagehide releases authenticated object URLs once", () => {
    const { root, window } = setupDom();
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      originalRevoke(url);
    };
    try {
      const url = URL.createObjectURL(new Blob(["image"]));
      registerPublicationObjectUrl(url);
      window.dispatchEvent(new window.Event("pagehide"));
      window.dispatchEvent(new window.Event("pagehide"));
      expect(revoked.filter((entry) => entry === url)).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      URL.revokeObjectURL = originalRevoke;
    }
  });

  test("a back/forward-cached pagehide keeps authenticated object URLs; a real unload revokes them", () => {
    const { root, window } = setupDom();
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      originalRevoke(url);
    };
    const pagehide = (persisted: boolean) => {
      const event = new window.Event("pagehide");
      Object.defineProperty(event, "persisted", { value: persisted });
      window.dispatchEvent(event);
    };
    try {
      const url = URL.createObjectURL(new Blob(["image"]));
      registerPublicationObjectUrl(url);
      // The page goes into the back/forward cache: Back must find its images.
      pagehide(true);
      expect(revoked).not.toContain(url);
      // The page really unloads.
      pagehide(false);
      expect(revoked.filter((entry) => entry === url)).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      URL.revokeObjectURL = originalRevoke;
    }
  });

  test("a variant lightbox skips authenticated bytes a surface could not decode", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      // The authenticated read answers with bytes that turn out to be corrupt.
      return new Response("corrupt", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <ImageVariantsCard
            sessionId={SESSION_ID}
            payload={{
              variants: [
                { url: "images/a.png", image_id: "img-a" },
                { url: "images/b.png", image_id: "img-b" },
              ],
            }}
          />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Pick and preview this variant"]');
      if (!trigger) throw new Error("missing variant preview trigger");
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));

      const featured = () => container.querySelector('button[aria-label="Open featured variant preview"] img');
      const thumbnail = () => container.querySelector('button[aria-label="Preview featured variant"] img');

      // The thumbnail decodes from the file route.
      await act(async () => thumbnail()?.dispatchEvent(new window.Event("load", { bubbles: true })));
      // The featured surface fails natively twice, recovers bytes through the
      // authenticated path, and those bytes do not decode either.
      for (let round = 0; round < 2; round += 1) await failThenProbeReady(featured() as Element, window);
      const blob = featured()?.getAttribute("src") ?? "";
      expect(blob.startsWith("blob:")).toBe(true);
      await act(async () => {
        featured()?.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
      });

      expect(lightboxState()).toBe("ready");
      const shown = document.querySelector('[role="dialog"] img')?.getAttribute("src") ?? "";
      expect(shown).not.toBe(blob);
      expect(shown).toContain(`/files/images/a.png`);
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a variant lightbox opens on the highest retry any surface reached, not the fresh featured request", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x", { status: 206 });
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <ImageVariantsCard
            sessionId={SESSION_ID}
            payload={{
              variants: [
                { url: "images/a.png", image_id: "img-a" },
                { url: "images/b.png", image_id: "img-b" },
              ],
            }}
          />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Pick and preview this variant"]');
      const image = trigger?.querySelector("img");
      if (!trigger || !image) throw new Error("missing variant image");

      await failThenProbeReady(image, window);
      const retriedImage = trigger.querySelector("img");
      expect(retriedImage?.getAttribute("src")).toContain("image_publication_retry=1");
      await act(async () => retriedImage?.dispatchEvent(new window.Event("load", { bubbles: true })));

      // Opening mounts a featured surface whose own request starts again at retry 0.
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      const featured = container.querySelector('button[aria-label="Open featured variant preview"] img');
      expect(featured?.getAttribute("src")).not.toContain("image_publication_retry");

      expect(lightboxState()).toBe("ready");
      expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toContain("image_publication_retry=1");
      // "Open in browser" opens the file route, never the viewer source.
      expect(lightboxLink("Open in browser")?.getAttribute("href")).toBe(
        `http://localhost/api/agent/sessions/${SESSION_ID}/files/images/a.png`,
      );
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a variant lightbox reaches the failure state once every mounted surface gave up", async () => {
    const originalFetch = globalThis.fetch;
    // The probe answers; the bytes cannot be read at all.
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("nope", { status: 403 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <ImageVariantsCard
            sessionId={SESSION_ID}
            payload={{
              variants: [
                { url: "images/a.png", image_id: "img-a" },
                { url: "images/b.png", image_id: "img-b" },
              ],
            }}
          />,
        ),
      );
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Pick and preview this variant"]');
      if (!trigger) throw new Error("missing variant preview trigger");

      // Picking swaps the grid layout for the featured + thumbnail one. Every grid surface unmounts
      // while still reporting "loading", so its slot stays stale for the rest of the visit; only the
      // mounted surfaces may decide what the open lightbox shows.
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(lightboxState()).toBe("loading");

      const featured = () => container.querySelector('button[aria-label="Open featured variant preview"] img');
      const thumbnail = () => container.querySelector('button[aria-label="Preview featured variant"] img');

      // The first failure on each surface makes it probe once more; the second one gives up.
      await failThenProbeReady(featured() as Element, window);
      await failThenProbeReady(thumbnail() as Element, window);
      await act(async () => {
        featured()?.dispatchEvent(new window.Event("error", { bubbles: true }));
        thumbnail()?.dispatchEvent(new window.Event("error", { bubbles: true }));
      });

      expect(lightboxState()).toBe("failed");
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("This image couldn't be loaded.");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });
});
