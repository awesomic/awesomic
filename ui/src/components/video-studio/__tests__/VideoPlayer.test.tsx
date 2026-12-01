import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { VideoPlayer } from "../VideoPlayer";

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: parsed.document,
    window: parsed.window,
    HTMLElement: parsed.window.HTMLElement,
    HTMLVideoElement: parsed.window.HTMLVideoElement,
    SVGElement: parsed.window.SVGElement,
    Event: parsed.window.Event,
    MouseEvent: parsed.window.MouseEvent,
    KeyboardEvent: parsed.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: parsed.window as unknown as Window };
}

describe("VideoPlayer", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  it("shows a recoverable media error with retry and download fallback", () => {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      root?.render(
        <VideoPlayer
          projectId="project-1"
          clips={[{ id: "take-1", url: "/video/project-1/take-1" }]}
          scenes={[]}
          selectedClipId="take-1"
        />,
      );
    });

    const firstVideo = dom.container.querySelector("video");
    if (!firstVideo) throw new Error("missing video");
    act(() => firstVideo.dispatchEvent(new dom.window.Event("error")));

    expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain("couldn’t be loaded or decoded");
    const download = dom.container.querySelector<HTMLAnchorElement>("a[download]");
    expect(download?.textContent).toContain("Download source");

    const retry = Array.from(dom.container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Retry"),
    );
    act(() => retry?.click());
    expect(dom.container.querySelector("video")).not.toBe(firstVideo);
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps the seek slider name stable and gives aspect radios roving focus", () => {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      root?.render(
        <VideoPlayer
          projectId="project-1"
          clips={[{ id: "take-1", url: "/video/project-1/take-1" }]}
          scenes={[]}
          selectedClipId="take-1"
          aspectRatio="16:9"
          onAspectChange={() => {}}
        />,
      );
    });

    const slider = dom.container.querySelector('[role="slider"]');
    expect(slider?.getAttribute("aria-label")).toBe("Seek");
    expect(slider?.hasAttribute("aria-labelledby")).toBe(false);

    const radios = Array.from(dom.container.querySelectorAll<HTMLElement>('[role="radio"]'));
    const activeRadio = radios.find((radio) => radio.getAttribute("aria-checked") === "true");
    expect(activeRadio?.getAttribute("tabindex")).toBe("0");
    expect(
      radios.filter((radio) => radio !== activeRadio).every((radio) => radio.getAttribute("tabindex") === "-1"),
    ).toBe(true);
  });
});
