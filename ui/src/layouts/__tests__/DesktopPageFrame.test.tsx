import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { DesktopPageFrame } from "../DesktopPageFrame";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

async function render(options: { desktop: boolean; entries: string[]; historyIdx: number }): Promise<HTMLElement> {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "navigator", {
    configurable: true,
    value: { platform: "MacIntel" },
  });
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
  });
  if (options.desktop) Object.assign(window, { todesktop: {} });
  Object.defineProperty(window, "history", { configurable: true, value: { state: { idx: options.historyIdx } } });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={options.entries} initialIndex={options.entries.length - 1}>
        <LocationProbe />
        <Routes>
          <Route path="/recents" element={<section data-testid="page">Recents</section>} />
          <Route path="/board" element={<section data-testid="page">Board</section>} />
          <Route element={<DesktopPageFrame />}>
            <Route path="/u/:userId" element={<section data-testid="page">Profile</section>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return container as unknown as HTMLElement;
}

function titleBar(container: HTMLElement): Element | null {
  return container.querySelector("[data-desktop-page-title-bar]");
}

function backButton(container: HTMLElement): HTMLButtonElement {
  const button = titleBar(container)?.querySelector("button");
  if (!button) throw new Error("missing Back");
  return button as HTMLButtonElement;
}

function location(container: HTMLElement): string | null | undefined {
  return container.querySelector('[data-testid="location"]')?.textContent;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("DesktopPageFrame", () => {
  test("the browser renders the page untouched, with no title bar", async () => {
    const container = await render({ desktop: false, entries: ["/u/1"], historyIdx: 0 });

    expect(titleBar(container)).toBeNull();
    expect(container.querySelector('[data-testid="page"]')?.textContent).toBe("Profile");
  });

  test("the desktop app gets a draggable title bar whose Back is clickable", async () => {
    const container = await render({ desktop: true, entries: ["/u/1"], historyIdx: 0 });
    const bar = titleBar(container);

    expect(bar?.className).toContain("app-region-drag");
    expect(backButton(container).className).toContain("app-region-no-drag");
    expect(backButton(container).textContent).toContain("Back");
    expect(container.querySelector('[data-testid="page"]')?.textContent).toBe("Profile");
  });

  test("the title bar's left padding reserves the shared traffic-light clearance", async () => {
    // linkedom drops CSS custom properties from inline style, so this checks the
    // consuming side; when the variable is published is covered by
    // use-mac-traffic-light-clearance.test.ts.
    const container = await render({ desktop: true, entries: ["/u/1"], historyIdx: 0 });

    expect(titleBar(container)?.className).toContain("pl-[max(0.75rem,var(--mac-traffic-light-clearance,0px))]");
  });

  test("Back returns to the page the user came from", async () => {
    const container = await render({ desktop: true, entries: ["/recents", "/u/1"], historyIdx: 1 });

    await act(async () => backButton(container).click());

    expect(location(container)).toBe("/recents");
  });

  test("Back on a cold deep link lands on home instead of doing nothing", async () => {
    const container = await render({ desktop: true, entries: ["/u/1"], historyIdx: 0 });

    await act(async () => backButton(container).click());

    expect(location(container)).toBe("/board");
  });
});
