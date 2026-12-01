import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { type FakeTimers, installFakeTimers } from "../../../test-utils/fake-timers";
import {
  HIDDEN_FRAME_RELEASE_MS,
  KEEP_FRAME_RUNNING_ATTR,
  pauseWhenHidden,
  releaseFrames,
  restoreFrames,
} from "../hidden-tab-frames";

function tabBox(): HTMLElement {
  const { document } = parseHTML(`<!doctype html><html><body><section id="box">
    <iframe id="preview" srcdoc="<p>site</p>"></iframe>
    <iframe id="app" src="https://app.example/"></iframe>
    <iframe id="web" src="https://web.example/" ${KEEP_FRAME_RUNNING_ATTR}></iframe>
    <iframe id="empty"></iframe>
    <video id="video"></video>
  </section></body></html>`);
  return document.getElementById("box") as unknown as HTMLElement;
}

const frame = (box: HTMLElement, id: string) => box.querySelector(`#${id}`) as HTMLIFrameElement;
const attrs = (el: Element) => ({ src: el.getAttribute("src"), srcdoc: el.getAttribute("srcdoc") });

describe("releaseFrames / restoreFrames", () => {
  test("unloads executable frames and loads the same documents back", () => {
    const box = tabBox();
    const released = releaseFrames(box);

    expect(released.map((entry) => entry.frame.id)).toEqual(["preview", "app"]);
    expect(attrs(frame(box, "preview"))).toEqual({ src: "about:blank", srcdoc: null });
    expect(attrs(frame(box, "app"))).toEqual({ src: "about:blank", srcdoc: null });
    // A web tab's frame may be somewhere its src no longer says: it keeps running.
    expect(attrs(frame(box, "web"))).toEqual({ src: "https://web.example/", srcdoc: null });
    expect(attrs(frame(box, "empty"))).toEqual({ src: null, srcdoc: null });

    restoreFrames(released);
    expect(attrs(frame(box, "preview"))).toEqual({ src: null, srcdoc: "<p>site</p>" });
    expect(attrs(frame(box, "app"))).toEqual({ src: "https://app.example/", srcdoc: null });
  });

  test("a frame re-pointed while hidden keeps its new document", () => {
    const box = tabBox();
    const released = releaseFrames(box);
    frame(box, "preview").setAttribute("srcdoc", "<p>new</p>");
    frame(box, "app").setAttribute("src", "https://app.example/next");

    restoreFrames(released);
    expect(attrs(frame(box, "preview"))).toEqual({ src: null, srcdoc: "<p>new</p>" });
    expect(frame(box, "app").getAttribute("src")).toBe("https://app.example/next");
  });

  test("a srcdoc frame re-pointed to a URL while hidden does not get its old document back", () => {
    const box = tabBox();
    const released = releaseFrames(box);
    // React swapped srcDoc for src: the srcdoc it would remove is already gone, and it sets the new src.
    frame(box, "preview").setAttribute("src", "https://new.example/");

    restoreFrames(released);
    expect(attrs(frame(box, "preview"))).toEqual({ src: "https://new.example/", srcdoc: null });
  });
});

describe("pauseWhenHidden", () => {
  let timers: FakeTimers;
  beforeEach(() => {
    timers = installFakeTimers();
  });
  afterEach(() => timers.restore());

  function mountedBox(): { box: HTMLElement; paused: string[] } {
    const box = tabBox();
    const paused: string[] = [];
    for (const media of box.querySelectorAll<HTMLMediaElement>("video")) media.pause = () => void paused.push(media.id);
    return { box, paused };
  }

  test("hiding pauses media at once and unloads frames only after staying hidden", () => {
    const { box, paused } = mountedBox();
    const hide = pauseWhenHidden(box);
    hide?.();
    expect(paused).toEqual(["video"]);
    expect(frame(box, "app").getAttribute("src")).toBe("https://app.example/");

    timers.advanceBy(HIDDEN_FRAME_RELEASE_MS);
    expect(frame(box, "app").getAttribute("src")).toBe("about:blank");

    pauseWhenHidden(box);
    expect(frame(box, "app").getAttribute("src")).toBe("https://app.example/");
    expect(frame(box, "preview").getAttribute("srcdoc")).toBe("<p>site</p>");
  });

  test("a quick switch back cancels the unload, so nothing reloads", () => {
    const { box } = mountedBox();
    pauseWhenHidden(box)?.();
    timers.advanceBy(HIDDEN_FRAME_RELEASE_MS - 1);
    pauseWhenHidden(box);
    expect(timers.nextDelay()).toBeNull();
    expect(frame(box, "app").getAttribute("src")).toBe("https://app.example/");
  });
});
