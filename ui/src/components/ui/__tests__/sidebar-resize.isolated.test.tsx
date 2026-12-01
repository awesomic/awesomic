import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { STORAGE_KEYS } from "../../../lib/storage-keys";
import { Sidebar, SidebarProvider } from "../sidebar";

const storage = new Map<string, string>();
let root: Root | null = null;

const testStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

let previousGlobals: Record<string, unknown>;
const GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "SVGElement",
  "Event",
  "navigator",
  "getComputedStyle",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

function installDom(width: number): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.matchMedia = ((query: string) => ({
    matches: width < 768,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    localStorage: testStorage,
  });
  const element = window.document.getElementById("root");
  if (!element) throw new Error("missing root");
  return element as unknown as HTMLElement;
}

async function renderResizableSidebar({
  width = 1_440,
  defaultOpen = true,
}: {
  width?: number;
  defaultOpen?: boolean;
} = {}) {
  const rootElement = installDom(width);
  root = createRoot(rootElement);
  await act(async () => {
    root?.render(
      <SidebarProvider defaultOpen={defaultOpen} resizable widthStorageKey={STORAGE_KEYS.personalSidebarWidth}>
        <Sidebar collapsible="icon">
          <div>Personal navigation</div>
        </Sidebar>
      </SidebarProvider>,
    );
  });
  return rootElement;
}

function wrapperWidth(rootElement: HTMLElement): string {
  const wrapper = rootElement.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
  if (!wrapper) throw new Error("missing sidebar wrapper");
  return wrapper.style.getPropertyValue("--sidebar-width");
}

function pointerEvent(type: string, pointerId: number, clientX: number): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: clientX },
    pointerId: { value: pointerId },
  });
  return event;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  storage.clear();
  Object.assign(globalThis, previousGlobals);
});

describe("resizable Sidebar", () => {
  test("renders the default and clamps malformed or oversized persisted widths", async () => {
    let rootElement = await renderResizableSidebar();
    expect(wrapperWidth(rootElement)).toBe("256px");
    act(() => root?.unmount());
    root = null;

    storage.set(STORAGE_KEYS.personalSidebarWidth, "malformed");
    rootElement = await renderResizableSidebar();
    expect(wrapperWidth(rootElement)).toBe("256px");
    act(() => root?.unmount());
    root = null;

    storage.set(STORAGE_KEYS.personalSidebarWidth, "900");
    rootElement = await renderResizableSidebar();
    expect(wrapperWidth(rootElement)).toBe("480px");
  });

  test("supports keyboard resizing and persists the width", async () => {
    const rootElement = await renderResizableSidebar();
    const separator = rootElement.querySelector<HTMLElement>('[role="separator"][aria-label="Resize sidebar"]');
    if (!separator) throw new Error("missing resize separator");
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: "ArrowRight" });

    await act(async () => separator.dispatchEvent(event));

    expect(wrapperWidth(rootElement)).toBe("272px");
    expect(storage.get(STORAGE_KEYS.personalSidebarWidth)).toBe("272");
  });

  test("captures pointer resizing, persists on release, restores on remount, and cleans up cancellation", async () => {
    let rootElement = await renderResizableSidebar();
    let separator = rootElement.querySelector<HTMLElement>('[role="separator"][aria-label="Resize sidebar"]');
    if (!separator) throw new Error("missing resize separator");
    const capturedPointers = new Set<number>();
    Object.assign(separator, {
      hasPointerCapture: (pointerId: number) => capturedPointers.has(pointerId),
      releasePointerCapture: (pointerId: number) => capturedPointers.delete(pointerId),
      setPointerCapture: (pointerId: number) => capturedPointers.add(pointerId),
    });

    await act(async () => {
      separator.dispatchEvent(pointerEvent("pointerdown", 7, 256));
      separator.dispatchEvent(pointerEvent("pointermove", 7, 360));
      separator.dispatchEvent(pointerEvent("pointerup", 7, 360));
    });

    expect(wrapperWidth(rootElement)).toBe("360px");
    expect(storage.get(STORAGE_KEYS.personalSidebarWidth)).toBe("360");
    expect(capturedPointers.size).toBe(0);
    expect(rootElement.querySelector(".fixed.inset-0")).toBeNull();

    act(() => root?.unmount());
    root = null;
    rootElement = await renderResizableSidebar();
    expect(wrapperWidth(rootElement)).toBe("360px");
    separator = rootElement.querySelector<HTMLElement>('[role="separator"][aria-label="Resize sidebar"]');
    if (!separator) throw new Error("missing restored resize separator");
    Object.assign(separator, {
      hasPointerCapture: (pointerId: number) => capturedPointers.has(pointerId),
      releasePointerCapture: (pointerId: number) => capturedPointers.delete(pointerId),
      setPointerCapture: (pointerId: number) => capturedPointers.add(pointerId),
    });

    await act(async () => {
      separator.dispatchEvent(pointerEvent("pointerdown", 8, 360));
      separator.dispatchEvent(pointerEvent("pointermove", 8, 400));
      separator.dispatchEvent(pointerEvent("pointercancel", 8, 400));
    });

    expect(wrapperWidth(rootElement)).toBe("400px");
    expect(storage.get(STORAGE_KEYS.personalSidebarWidth)).toBe("400");
    expect(capturedPointers.size).toBe(0);
    expect(rootElement.querySelector(".fixed.inset-0")).toBeNull();
  });

  test("does not expose the resize separator while collapsed or mobile", async () => {
    let rootElement = await renderResizableSidebar({ defaultOpen: false });
    expect(rootElement.querySelector('[aria-label="Resize sidebar"]')).toBeNull();
    act(() => root?.unmount());
    root = null;

    rootElement = await renderResizableSidebar({ width: 640 });
    expect(rootElement.querySelector('[aria-label="Resize sidebar"]')).toBeNull();
  });
});
