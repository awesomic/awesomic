/**
 * The history operation the chat panel really performs, on a real (linkedom)
 * DOM inside a MemoryRouter. Spawned by `agent-v2-panel-history.test.ts` so the
 * renderer state it leaves behind cannot reach the rest of the suite.
 *
 * §105: opening the panel pushed an entry and closing it pushed another, so the
 * chat's `navigate(-1)` restored `?view=preview` and re-opened the panel it had
 * just left. On a phone both halves must REPLACE — the mirror of
 * `ProjectCanvasPage.isolated.test.tsx` ("switches view tabs by replacing the
 * history entry").
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
  useSearchParams,
} from "react-router-dom";
import { buildAgentV2RouteSearchParams } from "../agent-v2-route-state";
import { mobileHistoryNavOptions } from "../mobile-history";

function NavProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return createElement(
    "div",
    { "data-nav-probe": "", "data-nav-type": navigationType, "data-search": location.search },
    location.pathname,
  );
}

// The page's own two writes, kept to the shape AgentV2Page uses: the same
// search-param builder, the same mobile-aware options object.
function PanelHost({ mobileViewport }: { mobileViewport: boolean }) {
  const [, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const panelNavOptions = mobileHistoryNavOptions(mobileViewport);
  const write = (mode: "chat" | "preview") => {
    setSearchParams((current) => buildAgentV2RouteSearchParams(current, { mode, filePath: null }), panelNavOptions);
  };
  return createElement(
    Fragment,
    null,
    createElement("button", { type: "button", "aria-label": "Preview", onClick: () => write("preview") }),
    createElement("button", { type: "button", "aria-label": "Back to chat", onClick: () => write("chat") }),
    createElement("button", { type: "button", "aria-label": "Back", onClick: () => navigate(-1) }),
  );
}

async function renderHost(mobileViewport: boolean) {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ["/recents", "/tasks/t1"], initialIndex: 1 },
        createElement(
          Routes,
          null,
          createElement(Route, {
            path: "*",
            element: createElement(
              Fragment,
              null,
              createElement(PanelHost, { mobileViewport }),
              createElement(NavProbe),
            ),
          }),
        ),
      ),
    );
  });
  const click = async (label: string) => {
    const button = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    await act(async () => {
      button?.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
  };
  const probe = () => container.querySelector<HTMLElement>("[data-nav-probe]");
  return {
    click,
    navType: () => probe()?.getAttribute("data-nav-type"),
    search: () => probe()?.getAttribute("data-search"),
    pathname: () => probe()?.textContent,
    cleanup: async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    },
  };
}

describe("the phone panel occupies zero history entries", () => {
  test("opening a panel tab replaces the history entry", async () => {
    const host = await renderHost(true);
    try {
      await host.click("Preview");
      expect(host.search()).toBe("?view=preview");
      expect(host.navType()).toBe("REPLACE");
    } finally {
      await host.cleanup();
    }
  });

  test("closing the panel replaces the history entry", async () => {
    const host = await renderHost(true);
    try {
      await host.click("Preview");
      await host.click("Back to chat");
      expect(host.search()).toBe("");
      expect(host.navType()).toBe("REPLACE");
    } finally {
      await host.cleanup();
    }
  });

  test("one back leaves the chat after a panel round trip", async () => {
    const host = await renderHost(true);
    try {
      await host.click("Preview");
      await host.click("Back to chat");
      await host.click("Back");
      expect(host.pathname()).toBe("/recents");
      expect(host.navType()).toBe("POP");
    } finally {
      await host.cleanup();
    }
  });

  test("desktop keeps pushing an entry for the panel", async () => {
    const host = await renderHost(false);
    try {
      await host.click("Preview");
      expect(host.navType()).toBe("PUSH");
      await host.click("Back to chat");
      expect(host.navType()).toBe("PUSH");
      // The pushed entry is exactly what desktop back is expected to restore.
      await host.click("Back");
      expect(host.search()).toBe("?view=preview");
    } finally {
      await host.cleanup();
    }
  });
});
