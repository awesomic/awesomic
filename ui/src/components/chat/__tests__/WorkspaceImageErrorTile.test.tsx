import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { WorkspaceImageErrorTile } = await import("../WorkspaceImageErrorTile");
const { WorkspaceImagePreviewCard } = await import("../WorkspaceImagePreviewCard");
const { workspaceFailureAllowsRetry, workspaceFailurePhrase } = await import("../../../lib/workspace-failure");

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

describe("workspace failure phrases", () => {
  test("every kind has a fixed phrase and no path", () => {
    const kinds = ["not_found", "unauthorized", "forbidden", "unavailable", "transient", "load_failed"] as const;
    for (const kind of kinds) {
      const phrase = workspaceFailurePhrase(kind);
      expect(phrase.length).toBeGreaterThan(0);
      // No path, no URL, no server body: one fixed sentence per failure.
      expect(phrase).not.toContain("/");
      expect(phrase).not.toContain("http");
      expect(phrase).not.toMatch(/\.[a-z0-9]{2,4}\b/i);
    }
  });

  test("a denied file is not worth a retry", () => {
    expect(workspaceFailureAllowsRetry("forbidden")).toBe(false);
    expect(workspaceFailureAllowsRetry("unauthorized")).toBe(true);
    expect(workspaceFailureAllowsRetry("transient")).toBe(true);
    expect(workspaceFailureAllowsRetry("load_failed")).toBe(true);
  });
});

describe("workspace image error tile", () => {
  test("shows the cause, a retry and the file's own link", async () => {
    const { root, container, window } = setupDom();
    let retried = 0;
    try {
      act(() =>
        root.render(
          <WorkspaceImageErrorTile
            cause="This file didn't load in time."
            canRetry
            onRetry={() => {
              retried += 1;
            }}
            href="http://localhost/api/agent/sessions/session-1/files/images/x.png"
            openLabel="Open hero.png"
          />,
        ),
      );

      expect(container.textContent).toContain("This file didn't load in time.");
      const button = container.querySelector("button");
      if (!button) throw new Error("missing retry");
      await act(async () => {
        button.dispatchEvent(new window.Event("click", { bubbles: true }));
        await Promise.resolve();
      });
      expect(retried).toBe(1);
      const link = container.querySelector("a");
      expect(link?.getAttribute("href")).toContain("/files/images/x.png");
      expect(container.textContent).toContain("Open hero.png");
    } finally {
      act(() => root.unmount());
    }
  });

  test("a denied file offers no retry", async () => {
    const { root, container } = setupDom();
    try {
      act(() =>
        root.render(
          <WorkspaceImageErrorTile
            cause="You don't have access to this file."
            canRetry={false}
            onRetry={() => {}}
            href="http://localhost/api/agent/sessions/session-1/files/images/x.png"
            openLabel="Open hero.png"
          />,
        ),
      );

      expect(container.textContent).toContain("You don't have access to this file.");
      expect(container.querySelector("button")).toBeNull();
      expect(container.querySelector("a")).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});

describe("workspace image preview card", () => {
  test("a failed publication shows the failure instead of an empty footprint", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      // The probe is refused outright: the publication ends at once.
      if (headers.get("range")) return new Response("gone", { status: 410 });
      return new Response("nope", { status: 404 });
    };
    const { root, container, window } = setupDom();
    try {
      act(() =>
        root.render(<WorkspaceImagePreviewCard sessionId="session-1" path="src/assets/hero.png" alt="Hero shot" />),
      );
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");

      // The native read fails and the publication gives up.
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // The failure is visible: the tile, not an empty box.
      expect(container.querySelector("[data-slot=alert]")).not.toBeNull();
      expect(container.textContent).toContain("Image unavailable");
      expect(container.textContent).toContain("This file isn't available.");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });
});
