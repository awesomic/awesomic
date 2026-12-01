import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

afterAll(() => mock.restore());

const storage: Record<string, string> = {};
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key) => storage[key] ?? null,
  setItem: (key, value) => {
    storage[key] = value;
  },
  removeItem: (key) => {
    delete storage[key];
  },
  clear: () => {
    for (const key of Object.keys(storage)) delete storage[key];
  },
  key: () => null,
  length: 0,
} as Storage;

afterEach(() => {
  globalThis.localStorage.clear();
});

const { GeneratedImageCard } = await import("../GeneratedImageCard");
const { IMAGE_PUBLICATION_RETRY_AT_MS } = await import("../WorkspacePublicationImage");
const { WorkspaceImagePublicationReadyProvider } = await import("../workspace-image-publication-ready");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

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

describe("GeneratedImageCard", () => {
  test("pins the bounded workspace publication retry schedule", () => {
    expect(IMAGE_PUBLICATION_RETRY_AT_MS).toEqual([0, 1000, 3000, 7000, 12000]);
  });

  test("routes a relative path through the auth file endpoint and shows the model under the image", () => {
    const html = renderToString(
      <GeneratedImageCard
        sessionId={SESSION_ID}
        payload={{
          url: "images/hero.png",
          image_id: "img-1",
          model: "google/gemini-3.1-flash-image",
          cost_usd: 0.03,
        }}
        durationLabel="2.1s"
        altText="A cinematic launch poster"
      />,
    );
    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/images/hero.png`);
    // Raw relative path must not appear as a bare <img src> (would 401).
    expect(html).not.toMatch(/src="images\/hero\.png"/);
    expect(html).toContain("google/gemini-3.1-flash-image");
    expect(html).toContain("$0.030");
    expect(html).toContain("2.1s");
    expect(html).toContain("Open hero.png preview");
    expect(html).toContain('alt="A cinematic launch poster"');
    expect(html).toContain('data-publication-state="loading"');
    expect(html).toContain('aria-label="Loading A cinematic launch poster"');
  });

  test("opens an in-app lightbox for a workspace image", async () => {
    const { root, container, window } = setupDom();
    try {
      await act(async () => {
        root.render(
          <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/hero.png", image_id: "img-1" }} />,
        );
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open hero.png preview"]');
      if (!trigger) throw new Error("missing preview trigger");
      const image = trigger.querySelector("img");
      if (!image) throw new Error("missing preview image");
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      await act(async () => image.dispatchEvent(new window.Event("load", { bubbles: true })));
    } finally {
      act(() => root.unmount());
    }
  });

  test("renders an external HTTPS URL as a link, never an image request", () => {
    const url = "https://cdn.example.com/a.png";
    const html = renderToString(
      <GeneratedImageCard sessionId={SESSION_ID} payload={{ url, image_id: "external", model: "x" }} />,
    );
    expect(html).toContain(`href="${url}"`);
    expect(html).not.toContain(`<img src="${url}"`);
    expect(html).not.toContain(`/api/agent/sessions/${SESSION_ID}/files/https`);
  });

  test.each([
    "javascript:alert(1)",
    "ftp://cdn.example.com/a.png",
    "data:image/png;base64,abc==",
    "blob:https://studio.awe/id",
  ])("renders unsupported image result %s as inert fallback text", (url) => {
    const html = renderToString(
      <GeneratedImageCard sessionId={SESSION_ID} payload={{ url, image_id: "unsafe", model: "x" }} />,
    );
    expect(html).toContain("Generated image unavailable");
    expect(html).not.toContain("<a");
    expect(html).not.toContain(`href="${url}"`);
    expect(html).not.toContain(`<img src="${url}"`);
  });

  test("always shows the workspace directory in the caption", () => {
    const html = renderToString(
      <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />,
    );
    expect(html).toContain("images/");
    expect(html).toContain("text-muted-foreground");
  });

  test("retries a workspace image after an authenticated publication probe succeeds", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x", { status: 206 });
    const { root, container, window } = setupDom();
    try {
      act(() => {
        root.render(<GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />);
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector("img")?.getAttribute("src")).toContain("image_publication_retry=1");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("only an exact ready hint triggers an immediate authorized reprobe", async () => {
    const originalFetch = globalThis.fetch;
    let published = false;
    let probes = 0;
    globalThis.fetch = async () => {
      probes += 1;
      return new Response("x", { status: published ? 206 : 404 });
    };
    const { root, container, window } = setupDom();
    const render = (signal: { nonce: number; sessionId: string; paths: string[] } | null) => (
      <WorkspaceImagePublicationReadyProvider signal={signal}>
        <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />
      </WorkspaceImagePublicationReadyProvider>
    );
    try {
      await act(async () => root.render(render(null)));
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(probes).toBe(1);

      await act(async () => root.render(render({ nonce: 1, sessionId: SESSION_ID, paths: ["images/other.png"] })));
      expect(probes).toBe(1);

      published = true;
      await act(async () => root.render(render({ nonce: 2, sessionId: SESSION_ID, paths: ["images/x.png"] })));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(probes).toBe(2);
      expect(container.querySelector("img")?.getAttribute("src")).toContain("image_publication_retry=1");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("fails closed to the file link when the publication probe loses authorization", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("forbidden", { status: 403 });
    const { root, container, window } = setupDom();
    try {
      act(() => {
        root.render(<GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />);
      });
      const firstImage = container.querySelector("img");
      if (!firstImage) throw new Error("missing initial image");
      await act(async () => {
        firstImage.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-publication-state="exhausted"]')).not.toBeNull();
      expect(container.querySelector("button")?.className).toContain("hidden");
      expect(container.querySelector("a")?.getAttribute("href")).toContain("/files/images/x.png");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a permanent non-auth 4xx exposes the fallback without polling", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async () => {
      probes += 1;
      return new Response("gone", { status: 410 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />),
      );
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(probes).toBe(1);
      expect(container.querySelector('[data-publication-state="exhausted"]')).not.toBeNull();
      expect(container.textContent).toContain("Open generated image file");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a cache-busted image decode failure falls back to the authenticated path", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    let authenticatedReads = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) {
        probes += 1;
        return new Response("x", { status: 206 });
      }
      // The bytes travel the probe's own path: bearer token and cookie.
      authenticatedReads += 1;
      return new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />),
      );
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const retryImage = container.querySelector("img");
      if (!retryImage) throw new Error("missing retry image");
      await act(async () => {
        retryImage.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // The probe is authorized, so the bytes are fetched through that same
      // path and rendered from an object URL.
      expect(probes).toBe(1);
      expect(authenticatedReads).toBe(1);
      expect(container.querySelector("img")?.getAttribute("src")?.startsWith("blob:")).toBe(true);
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("an image that cannot be loaded at all exhausts and says so", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("nope", { status: 403 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />),
      );
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const retryImage = container.querySelector("img");
      if (!retryImage) throw new Error("missing retry image");
      await act(async () => {
        retryImage.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-publication-state="exhausted"]')).not.toBeNull();
      expect(container.textContent).toContain("Image unavailable");
      expect(container.textContent).toContain("You don't have access to this file.");
      expect(container.textContent).toContain("Open generated image file");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a duplicate ready hint does not hide or reprobe an already loaded image", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async () => {
      probes += 1;
      return new Response("x", { status: 206 });
    };
    const { root, container, window } = setupDom();
    const render = (signal: { nonce: number; sessionId: string; paths: string[] } | null) => (
      <WorkspaceImagePublicationReadyProvider signal={signal}>
        <GeneratedImageCard sessionId={SESSION_ID} payload={{ url: "images/x.png", image_id: "img-x" }} />
      </WorkspaceImagePublicationReadyProvider>
    );
    try {
      await act(async () => root.render(render(null)));
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => image.dispatchEvent(new window.Event("load", { bubbles: true })));
      const loadedSrc = image.getAttribute("src");

      await act(async () => root.render(render({ nonce: 1, sessionId: SESSION_ID, paths: ["images/x.png"] })));

      // The publication probes once when it starts; the duplicate hint must
      // not probe again.
      expect(probes).toBe(1);
      expect(container.querySelector('[data-publication-state="loaded"]')).not.toBeNull();
      expect(container.querySelector("img")?.getAttribute("src")).toBe(loadedSrc);
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });
});
