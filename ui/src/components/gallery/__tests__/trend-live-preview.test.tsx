import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TrendPreviewLink } from "@/api/gallery";
import { installFakeTimers } from "../../../test-utils/fake-timers";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { TrendLivePreview } = await import("../trend-live-preview");

const originalGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  ResizeObserver: globalThis.ResizeObserver,
};
let root: Root;
let container: HTMLElement;

function setGlobals(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  setGlobals({
    document: dom.document,
    window: dom.window,
    ResizeObserver: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setGlobals(originalGlobals);
});

const LINK: TrendPreviewLink = {
  url: "/artifacts/gallery-preview/token.sig/index.html",
  expiresAt: Date.now() + 10 * 60_000,
};

async function settle(ms = 0) {
  await act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
}

describe("TrendLivePreview", () => {
  test("renders the private link in a scripts-only sandbox, scaled from a desktop width", async () => {
    const requested: string[] = [];
    await act(async () => {
      root.render(
        <TrendLivePreview
          itemId="item-1"
          title="Nebulon"
          request={async (id) => {
            requested.push(id);
            return LINK;
          }}
        />,
      );
    });
    await settle();
    const frame = container.querySelector("iframe");
    expect(requested).toEqual(["item-1"]);
    expect(frame?.getAttribute("src")).toBe("/api/artifacts/gallery-preview/token.sig/index.html");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
  });

  test("retries a failed link request once on its own, then offers Retry", async () => {
    let calls = 0;
    const request = async () => {
      calls += 1;
      throw new Error("offline");
    };
    await act(async () => {
      root.render(<TrendLivePreview itemId="item-1" title="Nebulon" request={request} />);
    });
    await settle(1_100);
    expect(calls).toBe(2);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("The live preview isn't available right now.");
    expect(container.textContent).toContain("Retry");
  });

  test("a background refresh keeps the open page and, when it fails, offers Retry in place", async () => {
    let calls = 0;
    const request = async (): Promise<TrendPreviewLink> => {
      calls += 1;
      if (calls === 1) return { url: "/artifacts/gallery-preview/first.sig/index.html", expiresAt: Date.now() };
      if (calls === 2) return { url: "/artifacts/gallery-preview/second.sig/index.html", expiresAt: Date.now() };
      throw new Error("offline");
    };
    await act(async () => {
      root.render(<TrendLivePreview itemId="item-1" title="Nebulon" request={request} />);
    });
    await settle();
    const frame = container.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("/api/artifacts/gallery-preview/first.sig/index.html");

    // The refreshed link does not reload the page (the viewer keeps their scroll).
    await settle(5_100);
    expect(calls).toBe(2);
    expect(container.querySelector("iframe")).toBe(frame);
    expect(frame?.getAttribute("src")).toBe("/api/artifacts/gallery-preview/second.sig/index.html");

    // The next refresh fails twice: the page stays and Retry shows beside it.
    await settle(6_200);
    expect(calls).toBe(4);
    expect(container.querySelector("iframe")).toBe(frame);
    expect(container.querySelector("[data-trend-preview-refresh-failed]")?.textContent).toContain("Retry");
  }, 20_000);

  test("swaps the iframe to a renewed link before the old token expires", async () => {
    const timers = installFakeTimers();
    try {
      let calls = 0;
      const request = async (): Promise<TrendPreviewLink> => {
        calls += 1;
        return {
          url: `/artifacts/gallery-preview/${calls}.sig/index.html`,
          expiresAt: Date.now() + 30_000,
        };
      };
      await act(async () => {
        root.render(<TrendLivePreview itemId="item-1" title="Nebulon" request={request} />);
        await Promise.resolve();
      });
      const frame = container.querySelector("iframe");
      expect(frame?.getAttribute("src")).toBe("/api/artifacts/gallery-preview/1.sig/index.html");

      await act(async () => {
        timers.advanceBy(10_000);
        await Promise.resolve();
      });
      expect(calls).toBe(2);
      expect(container.querySelector("iframe")).toBe(frame);
      expect(frame?.getAttribute("src")).toBe("/api/artifacts/gallery-preview/2.sig/index.html");
    } finally {
      timers.restore();
    }
  });
});
