import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import {
  setVideoStudioEnabledForTests,
  setVideoStudioEnabledFromServer,
} from "../../../../lib/video-studio-availability";
import { SidebarProvider } from "../../../ui";
import { ExplorePanel } from "../ExplorePanel";

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  window.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

async function render(): Promise<HTMLElement> {
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/explore"]}>
        <SidebarProvider>
          <ExplorePanel />
        </SidebarProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

const labels = (container: HTMLElement) => [...container.querySelectorAll("a")].map((a) => a.textContent?.trim());

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  setVideoStudioEnabledForTests(null);
  setVideoStudioEnabledFromServer(undefined);
});

describe("ExplorePanel Video Studio entry", () => {
  test("is hidden until the server says Video Studio is on", async () => {
    const container = await render();
    expect(labels(container)).not.toContain("Video Studio");
    expect(labels(container)).toContain("My submissions");
    expect(container.querySelector('a[href="/video-studio"]')).toBeNull();
  });

  test("shows and links to Video Studio while it is on, and follows the switch", async () => {
    setVideoStudioEnabledFromServer(true);
    const container = await render();
    expect(labels(container)).toContain("Video Studio");
    expect(container.querySelector('a[href="/video-studio"]')).not.toBeNull();

    await act(async () => {
      setVideoStudioEnabledFromServer(false);
    });
    expect(labels(container)).not.toContain("Video Studio");
  });

  test("the test override beats the server's answer in both directions", async () => {
    setVideoStudioEnabledFromServer(true);
    setVideoStudioEnabledForTests(false);
    expect(labels(await render())).not.toContain("Video Studio");
  });
});
