import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

afterAll(() => {
  mock.restore();
});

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

const { ImageVariantsCard, MAX_RENDERED_VARIANTS } = await import("../ImageVariantsCard");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

const variants = [
  { url: "images/a.png", image_id: "img-a" },
  { url: "images/b.png", image_id: "img-b" },
  { url: "images/c.png", image_id: "img-c" },
  { url: "images/d.png", image_id: "img-d" },
];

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

describe("ImageVariantsCard", () => {
  test("renders all variants and routes relative paths through buildFileUrl", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants,
          model: "google/gemini-3-pro-image",
          returned_n: 4,
          total_cost_usd: 0.12,
        }}
      />,
    );
    // Relative `variant.url` ("images/a.png") becomes
    // /api/agent/sessions/:id/files/<path>; the browser authenticates it with
    // the session cookie, so the URL itself carries no token.
    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/images/a.png`);
    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/images/d.png`);
    // Raw relative path must NOT appear as a bare <img src> (would 404).
    expect(html).not.toMatch(/src="images\/[ad]\.png"/);
    expect(html).toContain("4 variants");
    expect(html).toContain("google/gemini-3-pro-image");
    expect(html).toContain("$0.120");
    expect(html).not.toContain("Show all");
  });

  test("opens a grid variant in the lightbox and preserves the featured selection", async () => {
    const { root, container, window } = setupDom();
    try {
      await act(async () => root.render(<ImageVariantsCard sessionId={SESSION_ID} payload={{ variants }} />));
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Pick and preview this variant"]');
      if (!trigger) throw new Error("missing variant preview trigger");
      const image = trigger.querySelector("img");
      if (!image) throw new Error("missing variant image");
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(container.textContent).toContain("Show all");
      await act(async () => image.dispatchEvent(new window.Event("load", { bubbles: true })));
      expect(
        container.querySelector('button[aria-label="Preview featured variant"]')?.getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      act(() => root.unmount());
    }
  });

  test("shows the shared workspace output directory as plain metadata without a folder callback", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants: [
            { url: "src/assets/img/a.png", image_id: "img-a" },
            { url: "src/assets/img/b.png", image_id: "img-b" },
          ],
          returned_n: 2,
        }}
      />,
    );

    expect(html).toContain(">2 variants · src/assets/img/</span>");
    expect(html).not.toContain("Open output folder");
  });

  test("opens the shared workspace output directory without its trailing slash", async () => {
    const openedFolders: string[] = [];
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <ImageVariantsCard
            sessionId={SESSION_ID}
            payload={{
              variants: [
                { url: "src/assets/img/a.png", image_id: "img-a" },
                { url: "src/assets/img/b.png", image_id: "img-b" },
              ],
              model: "google/gemini-3-pro-image",
              returned_n: 2,
            }}
            onFolderClick={(path) => openedFolders.push(path)}
          />,
        ),
      );

      const folderButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open output folder src/assets/img"]',
      );
      if (!folderButton) throw new Error("missing output folder button");
      expect(folderButton.textContent).toBe("src/assets/img/");
      expect(container.textContent).toContain("google/gemini-3-pro-image");
      await act(async () => folderButton.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(openedFolders).toEqual(["src/assets/img"]);
    } finally {
      act(() => root.unmount());
    }
  });

  test("external HTTPS URLs render as links, never image requests", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants: [{ url: "https://cdn.example.com/a.png", image_id: "abs-a" }],
        }}
      />,
    );
    expect(html).toContain('href="https://cdn.example.com/a.png"');
    expect(html).not.toContain('<img src="https://cdn.example.com/a.png"');
    expect(html).not.toContain("/api/agent/sessions/11111111-1111-4111-8111-111111111111/files/https");
  });

  test.each([
    "javascript:alert(1)",
    "ftp://cdn.example.com/a.png",
    "data:image/png;base64,abc==",
    "blob:https://studio.awe/id",
  ])("renders unsupported variant %s as inert fallback text", (url) => {
    const html = renderToString(
      <ImageVariantsCard sessionId={SESSION_ID} payload={{ variants: [{ url, image_id: "unsafe" }] }} />,
    );
    expect(html).toContain("Generated image unavailable");
    expect(html).not.toContain("<a");
    expect(html).not.toContain(`href="${url}"`);
    expect(html).not.toContain(`<img src="${url}"`);
  });

  test("caps rendered variants at the named maximum", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants: Array.from({ length: 10 }, (_, index) => ({
            url: `images/${index}.png`,
            image_id: `img-${index}`,
          })),
        }}
      />,
    );
    expect(MAX_RENDERED_VARIANTS).toBe(8);
    expect(html.match(/<img/g)?.length).toBe(MAX_RENDERED_VARIANTS);
  });

  test("retries a failed variant after the workspace file becomes readable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("x", { status: 206 });
    const { root, container, window } = setupDom();
    try {
      act(() => root.render(<ImageVariantsCard sessionId={SESSION_ID} payload={{ variants: variants.slice(0, 1) }} />));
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

  test("relative image URLs encode path segments and never carry the session token", () => {
    globalThis.localStorage.setItem("somic_auth_token", "tok-123");

    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{ variants: [{ url: "images/generated hero.png", image_id: "img-space" }] }}
      />,
    );

    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/images/generated%20hero.png`);
    expect(html).not.toContain("access_token");
    expect(html).not.toContain("tok-123");
  });

  test("partial-success batch surfaces the failure count", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants: variants.slice(0, 2),
          requested_n: 4,
          returned_n: 2,
          partial_errors: ["network glitch", "another fail"],
        }}
      />,
    );
    expect(html).toContain("2 variants");
    expect(html).toContain("2 variants failed");
  });

  test("partial-success batch uses singular failure copy for one failed variant", () => {
    const html = renderToString(
      <ImageVariantsCard
        sessionId={SESSION_ID}
        payload={{
          variants: variants.slice(0, 3),
          requested_n: 4,
          returned_n: 3,
          partial_errors: ["one provider timeout"],
        }}
      />,
    );
    expect(html).toContain("3 variants");
    expect(html).toContain("1 variant failed");
    expect(html).not.toContain("1 variants failed");
  });

  test("does not show partial_errors line when there are no errors", () => {
    const html = renderToString(<ImageVariantsCard sessionId={SESSION_ID} payload={{ variants }} />);
    expect(html).not.toContain("variants failed");
  });
});
