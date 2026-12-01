import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { SettingsBackButton } from "../SettingsBackButton";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function setupDom(options: { phone: boolean; historyIndex: number }): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Event: window.Event,
  });
  Object.defineProperty(window, "history", { configurable: true, value: { state: { idx: options.historyIndex } } });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: options.phone, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  return container as unknown as HTMLElement;
}

function LocationProbe() {
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="location">{useLocation().pathname}</output>
      <button type="button" data-testid="forward" onClick={() => navigate(1)}>
        Forward
      </button>
    </div>
  );
}

async function render(container: HTMLElement, initialEntries: string[]): Promise<void> {
  await act(async () => {
    mountedRoot?.render(
      <MemoryRouter initialEntries={initialEntries} initialIndex={initialEntries.length - 1}>
        <SettingsBackButton />
        <LocationProbe />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
}

function findBack(container: HTMLElement): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Back");
}

afterEach(() => {
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("SettingsBackButton", () => {
  test("desktop shows no Back: the hub's side navigation owns leaving", async () => {
    const container = setupDom({ phone: false, historyIndex: 0 });
    await render(container, ["/settings/agent"]);
    expect(findBack(container)).toBeUndefined();
  });

  test("on a phone, Back replaces a cold settings entry with the home page (My Tasks)", async () => {
    const container = setupDom({ phone: true, historyIndex: 0 });
    await render(container, ["/settings/agent"]);
    const back = findBack(container);
    if (!back) throw new Error("missing Back button");

    await click(back);
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/board");
  });

  test("on a phone, Back returns to the previous entry and keeps settings as a forward entry", async () => {
    const container = setupDom({ phone: true, historyIndex: 1 });
    await render(container, ["/recents", "/settings/agent"]);
    const back = findBack(container);
    if (!back) throw new Error("missing Back button");

    await click(back);
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/recents");

    const forward = container.querySelector('[data-testid="forward"]');
    if (!forward) throw new Error("missing Forward probe");
    await click(forward);
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/settings/agent");
  });
});
