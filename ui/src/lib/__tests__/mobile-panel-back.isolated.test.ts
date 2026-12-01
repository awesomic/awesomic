/**
 * The phone panel's back contract on a real (linkedom) DOM with a mounted React
 * root. Spawned by `mobile-history-contract.test.ts` so the renderer state it
 * leaves behind cannot reach the rest of the suite.
 *
 * §105: Preview used to open fullscreen from the URL alone, so the entry the
 * back arrow restored re-opened exactly what the previous press had closed.
 * It now follows the navigation that brought the route in.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type MobilePanelBack, useMobilePanelBack } from "../../components/task/chat-nav-mobile/use-mobile-panel-back";

describe("fullscreen Preview belongs to the gesture, not to the URL", () => {
  let teardown: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await teardown?.();
    teardown = null;
  });

  async function mountPanel({
    isMobile = true,
    isPreview = false,
    navigationType = "PUSH",
  }: {
    isMobile?: boolean;
    isPreview?: boolean;
    navigationType?: "POP" | "PUSH" | "REPLACE";
  } = {}) {
    const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
    const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
    const saved = Object.fromEntries(
      [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
        key,
        (globalThis as Record<string, unknown>)[key],
      ]),
    );
    Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.assign(window, { requestAnimationFrame: (callback: () => void) => callback() as unknown as number });

    const fullscreen: boolean[] = [];
    const hides: number[] = [];
    let api: MobilePanelBack | null = null;

    function Host({
      preview,
      nav,
      routeIsPreview,
    }: {
      preview: boolean;
      nav: "POP" | "PUSH" | "REPLACE";
      routeIsPreview: boolean;
    }) {
      api = useMobilePanelBack({
        isMobile,
        isSplitOpen: preview,
        isPreview: preview,
        navigationType: nav,
        routeIsPreview,
        canLeave: async () => true,
        hideSplit: () => {
          hides.push(1);
        },
        setFullscreen: (open) => {
          fullscreen.push(open);
        },
      });
      return null;
    }

    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Host, { preview: isPreview, nav: navigationType, routeIsPreview: isPreview }));
    });
    // Unmount before the globals go back: a root left mounted keeps React's
    // renderer mid-work, and every later suite that renders inherits that.
    teardown = async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    };

    return {
      fullscreen,
      hides,
      panel: () => api as MobilePanelBack,
      // The URL and the page's mode agree unless a test says the URL lags or leads.
      setPreview: async (
        preview: boolean,
        nav: "POP" | "PUSH" | "REPLACE" = navigationType,
        routeIsPreview: boolean = preview,
      ) => {
        await act(async () => {
          root.render(createElement(Host, { preview, nav, routeIsPreview }));
        });
      },
    };
  }

  test("choosing Preview on this page goes fullscreen", async () => {
    const panel = await mountPanel({ navigationType: "REPLACE" });
    await panel.setPreview(true);
    expect(panel.fullscreen).toEqual([true]);
  });

  test("arriving in Preview from another page goes fullscreen", async () => {
    // The Files modal's "Open in Preview" pushes into this route.
    const panel = await mountPanel({ navigationType: "PUSH" });
    await panel.setPreview(true);
    expect(panel.fullscreen).toEqual([true]);
  });

  test("a cold load straight into Preview stays out of fullscreen", async () => {
    const panel = await mountPanel({ isPreview: true, navigationType: "POP" });
    expect(panel.fullscreen).toEqual([]);
  });

  test("Preview restored by the back arrow does not re-open fullscreen", async () => {
    const panel = await mountPanel({ navigationType: "REPLACE" });
    await panel.setPreview(true);
    // Leaving closes the fullscreen we opened; the POP must not re-open it.
    await panel.setPreview(false);
    // The back arrow replays `?view=preview` as a POP.
    await panel.setPreview(true, "POP");
    expect(panel.fullscreen).toEqual([true, false]);
  });

  test("tapping Preview after a back press still goes fullscreen", async () => {
    // The tap flips mode a render before the router reports its REPLACE, so
    // the hook still sees the previous POP while the URL still says chat.
    const panel = await mountPanel({ navigationType: "POP" });
    await panel.setPreview(true, "POP", false);
    expect(panel.fullscreen).toEqual([true]);
  });

  test("history replaying Preview stays out of fullscreen when the mode follows the URL a render later", async () => {
    // A back or forward press changes the URL first; the page's mode catches
    // up in an effect on the next render.
    const panel = await mountPanel({ navigationType: "POP" });
    await panel.setPreview(false, "POP", true);
    await panel.setPreview(true, "POP", true);
    expect(panel.fullscreen).toEqual([]);
  });

  test("leaving fullscreen on a phone also leaves the panel", async () => {
    const panel = await mountPanel({ navigationType: "REPLACE" });
    await panel.setPreview(true);
    await act(async () => {
      panel.panel().onCloseFullscreen();
    });
    expect(panel.fullscreen).toEqual([true, false]);
    expect(panel.hides).toHaveLength(1);
  });

  test("leaving Preview closes the fullscreen we opened", async () => {
    // The flag lives in a store that outlives this component, and while it is
    // set the page's only back gesture stays disabled.
    const panel = await mountPanel({ navigationType: "REPLACE" });
    await panel.setPreview(true);
    await panel.setPreview(false);
    expect(panel.fullscreen).toEqual([true, false]);
  });

  test("leaving a Preview we never expanded does not touch fullscreen", async () => {
    const panel = await mountPanel({ navigationType: "POP" });
    await panel.setPreview(true);
    await panel.setPreview(false);
    expect(panel.fullscreen).toEqual([]);
  });

  test("a desktop Preview never opens fullscreen", async () => {
    const panel = await mountPanel({ isMobile: false, navigationType: "PUSH" });
    await panel.setPreview(true);
    expect(panel.fullscreen).toEqual([]);
  });
});
